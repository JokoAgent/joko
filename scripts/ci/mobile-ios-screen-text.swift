import Foundation
import Vision

// Observe Simulator screenshots using Apple's local Vision framework. This does
// not inject accessibility values or change the app's pixels or navigation.
let wallpaperWords = CommandLine.arguments.count == 3 && CommandLine.arguments[2] == "--wallpaper-words"
guard CommandLine.arguments.count == 2 || wallpaperWords else {
  fatalError("Expected one Simulator screenshot path.")
}
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["en-US"]
request.usesLanguageCorrection = false
try VNImageRequestHandler(url: URL(fileURLWithPath: CommandLine.arguments[1])).perform([request])
let lines: [[String: Any]] = (request.results ?? []).compactMap { observation in
  guard let candidate = observation.topCandidates(1).first else { return nil }
  return ["text": String(candidate.string.prefix(500)), "confidence": candidate.confidence]
}
var output: [String: Any] = ["lines": lines]
if wallpaperWords {
  let terms = ["QUARRY", "CEDAR", "GRANITE", "COBALT", "WORKING", "DIRECTORY", "CHANGED", "FILES"]
  output["words"] = (request.results ?? []).flatMap { observation -> [[String: Any]] in
    guard let candidate = observation.topCandidates(1).first else { return [] }
    return terms.compactMap { term -> [String: Any]? in
      guard let range = candidate.string.range(of: "\\b" + term + "\\b", options: [.regularExpression, .caseInsensitive]),
            let box = try? candidate.boundingBox(for: range) else { return nil }
      let rect = box.boundingBox
      return ["text": term, "bounds": [rect.minX, 1 - rect.maxY, rect.width, rect.height]]
    }
  }
}
let bytes = try JSONSerialization.data(withJSONObject: output, options: [.sortedKeys])
FileHandle.standardOutput.write(bytes)
