import AVFoundation
import ImageIO

@main
enum PluginScreenImageChecks {
  private static func encoded(_ width: Int, _ height: Int, jpeg: Bool = false) -> String {
    let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                            space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)!
    context.setFillColor(gray: 1, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: CGFloat(width), height: CGFloat(height)))
    let data = NSMutableData()
    let type = jpeg ? "public.jpeg" : "public.png"
    let output = CGImageDestinationCreateWithData(data as CFMutableData, type as CFString, 1, nil)!
    CGImageDestinationAddImage(output, context.makeImage()!, nil)
    precondition(CGImageDestinationFinalize(output))
    return (jpeg ? "data:image/jpeg;base64," : "data:image/png;base64,") + (data as Data).base64EncodedString()
  }

  static func main() {
    let decoder = PluginScreenImage()
    let png = encoded(96, 64)
    for (uri, width, height) in [(png, 96, 64), (encoded(64, 96, jpeg: true), 64, 96), (encoded(3840, 2160), 1920, 1080)] {
      let sample = decoder.decode(uri)!
      let image = CMSampleBufferGetImageBuffer(sample)!
      precondition(CVPixelBufferGetWidth(image) == width && CVPixelBufferGetHeight(image) == height)
      precondition(CVPixelBufferGetPixelFormatType(image) == kCVPixelFormatType_32BGRA)
      precondition(CMSampleBufferGetPresentationTimeStamp(sample).isValid)
      CVPixelBufferLockBaseAddress(image, .readOnly)
      let pixel = CVPixelBufferGetBaseAddress(image)!.assumingMemoryBound(to: UInt8.self)
      precondition(pixel[0] > 220 && pixel[1] > 220 && pixel[2] > 220 && pixel[3] == 255)
      CVPixelBufferUnlockBaseAddress(image, .readOnly)
    }
    print("PASS plugin screen PNG, JPEG, portrait and bounded UHD presentation samples")
    for uri in ["https://example.invalid/screen.png", "data:image/png;base64,AAAA",
                "data:image/png;base64," + Data(count: 2 * 1024 * 1024 + 1).base64EncodedString(),
                png.replacingOccurrences(of: "image/png", with: "image/jpeg"), encoded(4097, 4096)] {
      precondition(decoder.decode(uri) == nil)
    }
    print("PASS plugin screen rejects external, malformed, oversize and mislabeled images")
  }
}
