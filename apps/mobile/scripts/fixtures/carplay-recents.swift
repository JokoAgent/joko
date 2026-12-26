@main
struct RecentTaskChecks {
  static func main() {
    var tasks = CarPlayRecents()
    let item = ["id": "row-a", "title": "Current task", "status": "task"]
    let blocked = item.merging(["status": "phoneOnly"]) { _, next in next }
    let shared = item.merging(["mode": "listenOnly"]) { _, next in next }
    let active = item.merging(["status": "running"]) { _, next in next }
    precondition(!tasks.replace([item, item, [:], ["title": "private"]]))
    precondition(tasks.rows.count == 1 && tasks.select("row-a", read: true))
    precondition(!tasks.begin("wrong", requestID: "one", text: "Result"))
    precondition(!tasks.begin("row-a", requestID: "one", text: String(repeating: "A", count: 51)))
    precondition(tasks.begin("row-a", requestID: "one", text: "Result"))
    precondition(!tasks.begin("row-a", requestID: "two", text: "Duplicate"))
    precondition(tasks.replace([blocked]) && tasks.request == nil && tasks.reading == nil)
    precondition(!tasks.select("row-a", read: true) && !tasks.select("row-a", read: false))
    precondition(!tasks.replace([shared]) && !tasks.select("row-a", read: false))
    precondition(tasks.select("row-a", read: true))
    precondition(tasks.replace([active]) && !tasks.select("row-a", read: true))
    precondition(tasks.select("row-a", read: false))
    precondition(!tasks.replace((0...12).map { ["id": String($0), "title": "Task", "status": "conversation"] }))
    precondition(tasks.rows.count == 8 && tasks.entry("8") == nil && tasks.entry("row-a") == nil)
    print("Validated car task identity, compact rows, approval, speech and live access")
  }
}
