#if DEBUG
import Foundation

/// Three tmux sessions of the `demo` set, shown through devd's mirror (`devbox://thread/<id>`): Claude Code in
/// `dev-orchard-api-3`, which takes messages (a send is refused: text already sits in the terminal's prompt), Codex in
/// `dev-acme-cli`, which is read-only, and Grok in `dev-lumen-sketch`, which the mirror cannot read. Their streams are
/// open and silent. Every name here is invented.
enum MirrorFixtures {
    static let claudeId = "dev-orchard-api-3"
    static let codexId = "dev-acme-cli"
    static let unreadableId = "dev-lumen-sketch"
    /// A long Claude Code conversation for ThreadEdge's test; served, but not in the live list, so no screen lists it.
    static let longId = "dev-orchard-import"
    /// Every session's here.
    static let createdAt = 1790000000000

    static let routes: [String: FixtureMode.Responder] = {
        var r: [String: FixtureMode.Responder] = [:]
        for (id, body) in [(claudeId, claude), (codexId, codex), (unreadableId, grok), (longId, long)] {
            let base = "/api/sessions/\(id)"
            r["GET \(base)/thread"] = { _ in FixtureResponse(status: 409, body: Data(#"{"error":"not-a-chat-session"}"#.utf8)) }
            r["GET \(base)/mirror"] = { _ in
                guard let activity = FixtureEvents.activities[id] else { return FixtureResponse(body: Data(body.utf8)) }
                var whole = try! JSONSerialization.jsonObject(with: Data(body.utf8)) as! [String: Any]
                var mirror = whole["mirror"] as! [String: Any]
                mirror["activity"] = activity
                whole["mirror"] = mirror
                return .json(whole)
            }
            r["GET \(base)/mirror/stream"] = { _ in
                var stream = FixtureResponse.openStream
                stream.events = .mirror(id)
                return stream
            }
            r["GET \(base)/changes"] = { _ in
                .json(["base": "origin/main", "totals": ["files": 0, "added": 0, "removed": 0], "files": [Any]()])
            }
        }
        r["POST /api/sessions/\(claudeId)/mirror/messages"] = { _ in
            FixtureResponse(status: 409, body: Data(#"""
                {"error":"terminal-has-draft","message":"Text is already typed into the terminal's prompt. Send or clear it in the terminal first."}
                """#.utf8))
        }
        r["POST /api/sessions/\(codexId)/mirror/messages"] = { _ in
            FixtureResponse(status: 409, body: Data(#"""
                {"error":"codex-send-unsupported","message":"Sending from chat isn't available for Codex yet; reply in the terminal."}
                """#.utf8))
        }
        return r
    }()

    /// The session's mirror info as its route serves it now (FixtureEvents' frame); nil for a session without one.
    static func info(_ id: String) -> [String: Any]? {
        let bodies = [claudeId: claude, codexId: codex, unreadableId: grok, longId: long]
        guard let body = bodies[id], let whole = try? JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any],
              var mirror = whole["mirror"] as? [String: Any] else { return nil }
        if let activity = FixtureEvents.activities[id] { mirror["activity"] = activity }
        return mirror
    }

    /// The sessions' rows for the live list (ThreadFixtures serves it), so the header names them.
    static let liveSessions = #"""
    {"id":"dev-orchard-api-3","folder":"orchard","project":"orchard","repo":"api","container":"dev-orchard-api-3",
     "port_base":40200,"status":"running","solo":0,"created_at":1790000000000,"last_active_at":1790000600000,"important":0,
     "name":null,"critic":0,"agent":"claude","ports":[],"claudeState":"idle","cpuPct":0,"memBytes":0,
     "workspace":"/workspace","accountId":null,"runtime":"tmux"},
    {"id":"dev-acme-cli","folder":"acme","project":"acme","repo":"cli","container":"dev-acme-cli",
     "port_base":40300,"status":"running","solo":0,"created_at":1790000000000,"last_active_at":1790000600000,"important":0,
     "name":null,"critic":0,"agent":"codex","ports":[],"claudeState":"idle","cpuPct":0,"memBytes":0,
     "workspace":"/workspace","accountId":null,"runtime":"tmux"},
    {"id":"dev-lumen-sketch","folder":"lumen","project":"lumen","repo":"sketch","container":"dev-lumen-sketch",
     "port_base":40400,"status":"running","solo":0,"created_at":1790000000000,"last_active_at":1790000600000,"important":0,
     "name":null,"critic":0,"agent":"grok","ports":[],"claudeState":"idle","cpuPct":0,"memBytes":0,
     "workspace":"/workspace","accountId":null,"runtime":"tmux"}
    """#

    private static let grok = #"""
    {"mirror":{"state":"unsupported","agent":"Grok","conversationId":null,"activity":null,"terminalPrompt":null,
      "sendBlock":{"code":"unsupported-agent","message":"Chat view isn't supported for Grok yet."}},
     "snapshot":{"lastSeq":0,"seenSeq":0,"pending":[],"background":[],"native":null,"runs":[],"items":[]}}
    """#

    private static let claude = #"""
    {"mirror":{"state":"live","agent":"Claude Code","conversationId":"c-1","activity":"idle","terminalPrompt":null,"sendBlock":null},
     "snapshot":{"lastSeq":12,"seenSeq":0,"pending":[],"background":[],"native":{"harness":"claude","nativeThreadId":"c-1","account":null,"model":null},
      "runs":[{"runId":"mirror:u1","origin":"user","status":"completed","harness":"claude","nativeThreadId":"c-1","model":null,
        "queuedAt":null,"startedAt":1790000000000,"endedAt":1790000040000,"endedSeq":12,"usage":null,"error":null}],
      "items":[
       {"seq":2,"runId":"mirror:u1","itemId":"user:u1","kind":"user","text":"Why does the health check time out on cold starts?","ts":1790000000000,"status":"done"},
       {"seq":4,"runId":"mirror:u1","itemId":"a1","kind":"assistant","text":"I'll check how the server starts.","ts":1790000004000,"status":"done"},
       {"seq":6,"runId":"mirror:u1","itemId":"t1","kind":"tool","text":"","tool":"Bash","input":{"command":"grep -n 'listen\\|migrate' src/server.ts"},"output":"12:  await migrate(db);\n18:  app.listen(port);","isError":false,"status":"done","ts":1790000010000},
       {"seq":10,"runId":"mirror:u1","itemId":"a2","kind":"assistant","text":"The server runs the database migrations **before** it listens, so the health check has nothing to talk to until they finish. On a cold start that takes about 20 s, longer than the check's 10 s timeout.\n\nListening first and answering `503` until the migrations are done would fix it.","ts":1790000039000,"status":"done"}]}}
    """#

    /// Seven turns of prompt, work and a long answer, ending in a quiet notice: resting at its end, the top edge cuts a
    /// row at most window heights.
    private static let long: String = {
        let para = "The importer reads each row, normalises the dates and writes the batch in one transaction, so a failure leaves nothing half written. "
        let answer = String(repeating: para, count: 4) + "\\n\\n- **Order:** rows keep their order.\\n- **Errors:** the first bad row stops the batch.\\n\\n"
            + String(repeating: para, count: 3)
        var items: [String] = [], runs: [String] = [], seq = 0
        func next() -> Int { seq += 2; return seq }
        for t in 1...7 {
            let run = "mirror:u\(t)"
            items.append(#"{"seq":\#(next()),"runId":"\#(run)","itemId":"user:u\#(t)","kind":"user","text":"Check step \#(t) of the import pipeline","ts":1790000000000,"status":"done"}"#)
            items.append(#"{"seq":\#(next()),"runId":"\#(run)","itemId":"a\#(t)","kind":"assistant","text":"I'll look at it.","ts":1790000001000,"status":"done"}"#)
            items.append(#"{"seq":\#(next()),"runId":"\#(run)","itemId":"t\#(t)","kind":"tool","text":"","tool":"Bash","input":{"command":"bun test test/import-\#(t).test.ts"},"output":"3 pass\n0 fail","isError":false,"status":"done","ts":1790000002000}"#)
            items.append(#"{"seq":\#(next()),"runId":"\#(run)","itemId":"b\#(t)","kind":"assistant","text":"\#(answer)","ts":1790000003000,"status":"done"}"#)
            runs.append(#"{"runId":"\#(run)","origin":"user","status":"completed","harness":"claude","nativeThreadId":"c-9","model":null,"queuedAt":null,"startedAt":1790000000000,"endedAt":1790000004000,"endedSeq":\#(seq),"usage":null,"error":null}"#)
        }
        items.append(#"{"seq":\#(next()),"runId":null,"itemId":null,"kind":"notice","text":"Conversation compacted","ts":1790000005000,"status":"done"}"#)
        return #"""
        {"mirror":{"state":"live","agent":"Claude Code","conversationId":"c-9","activity":"idle","terminalPrompt":null,"sendBlock":null},
         "snapshot":{"lastSeq":\#(seq),"seenSeq":0,"pending":[],"background":[],"native":{"harness":"claude","nativeThreadId":"c-9","account":null,"model":null},
          "runs":[\#(runs.joined(separator: ","))],"items":[\#(items.joined(separator: ","))]}}
        """#
    }()

    private static let codex = #"""
    {"mirror":{"state":"live","agent":"Codex","conversationId":"01aaaaaa-0000-7000-8000-000000000001","activity":"idle","terminalPrompt":null,
      "sendBlock":{"code":"codex-send-unsupported","message":"Sending from chat isn't available for Codex yet; reply in the terminal."}},
     "snapshot":{"lastSeq":9,"seenSeq":0,"pending":[],"background":[],
      "native":{"harness":"codex","nativeThreadId":"01aaaaaa-0000-7000-8000-000000000001","account":null,"model":null},
      "runs":[{"runId":"mirror:b1","origin":"user","status":"completed","harness":"codex","nativeThreadId":"01aaaaaa-0000-7000-8000-000000000001","model":null,
        "queuedAt":null,"startedAt":1790000000000,"endedAt":1790000030000,"endedSeq":9,"usage":null,"error":null}],
      "items":[
       {"seq":2,"runId":"mirror:b1","itemId":"user:u1","kind":"user","text":"Add a --json flag to the status command","ts":1790000000000,"status":"done"},
       {"seq":4,"runId":"mirror:b1","itemId":"call-1","kind":"tool","text":"","tool":"exec","input":{"cmd":"bun test test/status.test.ts"},"output":"4 pass\n0 fail","isError":false,"status":"done","ts":1790000020000},
       {"seq":7,"runId":"mirror:b1","itemId":"m1","kind":"assistant","text":"Added `--json` to `status`: it prints the same fields as one JSON object. The four status tests pass.","ts":1790000029000,"status":"done"}]}}
    """#
}
#endif
