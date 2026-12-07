import Foundation
import Testing
@testable import InfinitaryKit

/// The captain's choice on the long Crewmate tab: its read each second carries lines only when the transcript changed.
/// The record names the revision it draws, and the home answers that it still stands with no lines
/// (`crewmate-transcript-held`); the shapes are the published contract's answers to `inf:tasks:crewmate`.
struct PhoneCrewReadTests {
    private func read(_ json: [String: Any]) throws -> PhoneCrewRead {
        try JSONDecoder().decode(PhoneCrewRead.self, from: JSONSerialization.data(withJSONObject: json))
    }

    @Test func anUnmovedTranscriptReadsAsStillStanding() throws {
        let answer = try read(["taskId": "t-buoys", "revision": "s1.jsonl:4|s0:0|r0|i0|open", "unchanged": true])
        guard case .unchanged = answer else { Issue.record("an unchanged answer decoded as a transcript"); return }
    }

    @Test func aMovedTranscriptReadsWholeWithItsRevision() throws {
        let answer = try read([
            "taskId": "t-buoys", "earlier": 0, "revision": "s1.jsonl:5|s0:0|r0|i0|open",
            "lines": [["id": "brief", "kind": "brief", "at": 1, "text": "Count the buoys."]],
        ])
        guard case .crew(let crew) = answer else { Issue.record("a transcript decoded as unchanged"); return }
        #expect(crew.revision == "s1.jsonl:5|s0:0|r0|i0|open")
        #expect(crew.lines.map(\.words) == ["Count the buoys."])
    }
}
