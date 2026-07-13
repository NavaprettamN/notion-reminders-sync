import Darwin
import EventKit
import Foundation
import MachO

// remindersctl — the only thing in this project that touches EventKit.
//
// Speaks JSON on stdin/stdout so the TypeScript side can drive it without caring
// about Apple frameworks. Every command exits 0 on success, non-zero with a JSON
// error on stderr otherwise.

// MARK: - Wire types

/// A reminder as the TypeScript side sees it. `due` is always an absolute instant:
/// the caller is responsible for deciding what time a date-only Notion date means.
struct ReminderDTO: Codable {
    var id: String?
    var title: String
    var due: Date?
    var priority: String?  // "high" | "medium" | "low" | nil
    var notes: String?
    var completed: Bool
    /// Reported on read only. A reminder with a due date but no alarm never notifies,
    /// so the sync asserts on this.
    var hasAlarm: Bool?
}

struct ErrorDTO: Codable {
    let error: String
}

// MARK: - Priority mapping
//
// EventKit stores priority as an Int (RFC 5545): 0 = none, 1–4 high, 5 medium, 6–9 low.

private func priorityToInt(_ p: String?) -> Int {
    switch p?.lowercased() {
    case "high": return 1
    case "medium": return 5
    case "low": return 9
    default: return 0
    }
}

private func priorityToString(_ i: Int) -> String? {
    switch i {
    case 1...4: return "high"
    case 5: return "medium"
    case 6...9: return "low"
    default: return nil
    }
}

// MARK: - Exit helpers

private func fail(_ message: String) -> Never {
    let data = (try? JSONEncoder().encode(ErrorDTO(error: message))) ?? Data()
    FileHandle.standardError.write(data)
    FileHandle.standardError.write("\n".data(using: .utf8)!)
    exit(1)
}

private func emit<T: Encodable>(_ value: T) {
    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .iso8601
    encoder.outputFormatting = [.sortedKeys]
    guard let data = try? encoder.encode(value) else { fail("failed to encode output") }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

private func readStdinJSON<T: Decodable>(_ type: T.Type) -> T {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    do {
        return try decoder.decode(type, from: data)
    } catch {
        fail("invalid JSON on stdin: \(error)")
    }
}

// MARK: - TCC responsibility
//
// macOS attributes a privacy prompt not to the process that asks but to the process
// held *responsible* for it — for a CLI, that's the terminal app that spawned the
// shell. So the same binary is granted access under launchd (where it is responsible
// for itself) and denied when run from a terminal whose app lacks the grant.
//
// Re-exec ourselves having disclaimed responsibility, so we are always our own
// responsible process. One TCC grant, keyed to this binary, works everywhere — and the
// user never has to hand their terminal blanket access to every reminder they own.
private func reexecDisclaimingResponsibility() {
    guard ProcessInfo.processInfo.environment["REMINDERSCTL_DISCLAIMED"] == nil else { return }

    // Private but long-stable SPI (spawn_private.h); resolve it rather than link it.
    typealias SetDisclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
    let RTLD_DEFAULT = UnsafeMutableRawPointer(bitPattern: -2)
    guard let symbol = dlsym(RTLD_DEFAULT, "responsibility_spawnattrs_setdisclaim") else { return }
    let setDisclaim = unsafeBitCast(symbol, to: SetDisclaim.self)

    var pathBuffer = [CChar](repeating: 0, count: Int(PATH_MAX))
    var pathSize = UInt32(pathBuffer.count)
    guard _NSGetExecutablePath(&pathBuffer, &pathSize) == 0 else { return }
    let executable = String(cString: pathBuffer)

    var attrs: posix_spawnattr_t?
    guard posix_spawnattr_init(&attrs) == 0 else { return }
    defer { posix_spawnattr_destroy(&attrs) }
    guard setDisclaim(&attrs, 1) == 0 else { return }
    // SETEXEC replaces this process image rather than forking, so stdin/stdout and the
    // exit code pass straight through and callers never notice the re-exec.
    guard posix_spawnattr_setflags(&attrs, Int16(POSIX_SPAWN_SETEXEC)) == 0 else { return }

    var argv: [UnsafeMutablePointer<CChar>?] = CommandLine.arguments.map { strdup($0) }
    argv.append(nil)

    var environment = ProcessInfo.processInfo.environment
    environment["REMINDERSCTL_DISCLAIMED"] = "1"
    var envp: [UnsafeMutablePointer<CChar>?] = environment.map { strdup("\($0.key)=\($0.value)") }
    envp.append(nil)

    // On success this never returns. If it fails we fall through and run normally,
    // which at worst produces the ordinary "access denied" message.
    _ = posix_spawn(nil, executable, nil, &attrs, &argv, &envp)
}

// MARK: - Store access

/// Requests full access to Reminders. Under launchd there is no one to answer the
/// prompt, so `setup` runs this interactively once; every later run inherits the grant.
private func makeStore() -> EKEventStore {
    let store = EKEventStore()
    let semaphore = DispatchSemaphore(value: 0)
    var granted = false
    var authError: Error?

    store.requestFullAccessToReminders { ok, err in
        granted = ok
        authError = err
        semaphore.signal()
    }
    semaphore.wait()

    if let authError {
        fail("reminders access failed: \(authError.localizedDescription)")
    }
    guard granted else {
        fail("reminders access denied — grant it in System Settings > Privacy & Security > Reminders")
    }
    return store
}

private func findList(_ store: EKEventStore, named name: String) -> EKCalendar? {
    store.calendars(for: .reminder).first { $0.title == name }
}

private func requireList(_ store: EKEventStore, named name: String) -> EKCalendar {
    guard let list = findList(store, named: name) else {
        fail("reminders list '\(name)' not found — run `remindersctl ensure-list --list \"\(name)\"`")
    }
    return list
}

/// EventKit's fetch is callback-based; block until it lands.
private func fetchReminders(_ store: EKEventStore, in list: EKCalendar) -> [EKReminder] {
    let predicate = store.predicateForReminders(in: [list])
    let semaphore = DispatchSemaphore(value: 0)
    var result: [EKReminder] = []

    store.fetchReminders(matching: predicate) { reminders in
        result = reminders ?? []
        semaphore.signal()
    }
    semaphore.wait()
    return result
}

private func requireReminder(_ store: EKEventStore, id: String) -> EKReminder {
    guard let item = store.calendarItem(withIdentifier: id) as? EKReminder else {
        fail("no reminder with id '\(id)'")
    }
    return item
}

// MARK: - Applying a DTO to an EKReminder

private func apply(_ dto: ReminderDTO, to reminder: EKReminder) {
    reminder.title = title(from: dto)
    reminder.notes = dto.notes
    reminder.priority = priorityToInt(dto.priority)
    reminder.isCompleted = dto.completed

    // Reset the due date and alarms, then rebuild — otherwise clearing a due date in
    // Notion would leave a stale alarm firing forever.
    reminder.dueDateComponents = nil
    for alarm in reminder.alarms ?? [] {
        reminder.removeAlarm(alarm)
    }

    if let due = dto.due {
        reminder.dueDateComponents = Calendar.current.dateComponents(
            [.year, .month, .day, .hour, .minute], from: due)
        // A due date alone does NOT notify. The alarm is the entire point of this project.
        reminder.addAlarm(EKAlarm(absoluteDate: due))
    }
}

private func title(from dto: ReminderDTO) -> String {
    dto.title.isEmpty ? "(untitled)" : dto.title
}

private func toDTO(_ reminder: EKReminder) -> ReminderDTO {
    var due: Date?
    if let components = reminder.dueDateComponents {
        due = Calendar.current.date(from: components)
    }
    return ReminderDTO(
        id: reminder.calendarItemIdentifier,
        title: reminder.title ?? "",
        due: due,
        priority: priorityToString(reminder.priority),
        notes: reminder.notes,
        completed: reminder.isCompleted,
        hasAlarm: !(reminder.alarms ?? []).isEmpty
    )
}

private func save(_ store: EKEventStore, _ reminder: EKReminder) {
    do {
        try store.save(reminder, commit: true)
    } catch {
        fail("failed to save reminder: \(error.localizedDescription)")
    }
}

// MARK: - Argument parsing

private func flag(_ name: String, _ args: [String]) -> String? {
    guard let i = args.firstIndex(of: "--\(name)"), i + 1 < args.count else { return nil }
    return args[i + 1]
}

private func requireFlag(_ name: String, _ args: [String]) -> String {
    guard let value = flag(name, args) else { fail("missing required --\(name)") }
    return value
}

// MARK: - Commands

reexecDisclaimingResponsibility()

let args = Array(CommandLine.arguments.dropFirst())
guard let command = args.first else {
    fail("usage: remindersctl <auth|ensure-list|list|create|update|delete> [flags]")
}

switch command {

// Triggers the TCC prompt. Run interactively once during setup.
case "auth":
    _ = makeStore()
    emit(["ok": true])

// Creates the list if absent. Warns (but does not fail) if it isn't iCloud-backed,
// since a local-only list will never reach the iPhone — which defeats the purpose.
case "ensure-list":
    let name = requireFlag("list", args)
    let store = makeStore()

    if let existing = findList(store, named: name) {
        emit([
            "created": false,
            "syncsToPhone": existing.source.sourceType == .calDAV,
        ])
        break
    }

    guard
        let source = store.sources.first(where: { $0.sourceType == .calDAV })
            ?? store.sources.first(where: { $0.sourceType == .local })
    else {
        fail("no reminders source available to create a list in")
    }

    let list = EKCalendar(for: .reminder, eventStore: store)
    list.title = name
    list.source = source
    do {
        try store.saveCalendar(list, commit: true)
    } catch {
        fail("failed to create list '\(name)': \(error.localizedDescription)")
    }
    emit([
        "created": true,
        "syncsToPhone": source.sourceType == .calDAV,
    ])

// Every reminder in the list, completed ones included — the sync needs to see
// completions to push them back to Notion.
case "list":
    let name = requireFlag("list", args)
    let store = makeStore()
    let list = requireList(store, named: name)
    emit(fetchReminders(store, in: list).map(toDTO))

case "create":
    let name = requireFlag("list", args)
    let store = makeStore()
    let list = requireList(store, named: name)
    let dto = readStdinJSON(ReminderDTO.self)

    let reminder = EKReminder(eventStore: store)
    reminder.calendar = list
    apply(dto, to: reminder)
    save(store, reminder)
    emit(toDTO(reminder))

case "update":
    let store = makeStore()
    let dto = readStdinJSON(ReminderDTO.self)
    guard let id = dto.id else { fail("update requires an `id`") }

    let reminder = requireReminder(store, id: id)
    apply(dto, to: reminder)
    save(store, reminder)
    emit(toDTO(reminder))

case "delete":
    let id = requireFlag("id", args)
    let store = makeStore()
    let reminder = requireReminder(store, id: id)
    do {
        try store.remove(reminder, commit: true)
    } catch {
        fail("failed to delete reminder: \(error.localizedDescription)")
    }
    emit(["ok": true])

default:
    fail("unknown command '\(command)'")
}
