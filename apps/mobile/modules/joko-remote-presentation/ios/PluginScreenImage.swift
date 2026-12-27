import AVFoundation
import CoreImage
import ImageIO

/// Only the bounded, already composited image from the live-screen service
/// crosses this boundary. There is no URL loader or second media connection.
final class PluginScreenImage {
  private let context = CIContext(options: [.cacheIntermediates: false])
  private let byteLimit = 2 * 1024 * 1024

  func decode(_ uri: String) -> CMSampleBuffer? {
    let prefix: String
    let imageType: String
    if uri.hasPrefix("data:image/jpeg;base64,") {
      prefix = "data:image/jpeg;base64,"
      imageType = "public.jpeg"
    } else if uri.hasPrefix("data:image/png;base64,") {
      prefix = "data:image/png;base64,"
      imageType = "public.png"
    } else { return nil }
    guard uri.utf8.count <= prefix.utf8.count + ((byteLimit + 2) / 3) * 4,
          let data = Data(base64Encoded: String(uri.dropFirst(prefix.count))), data.count <= byteLimit,
          let source = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(source) == 1,
          let type = CGImageSourceGetType(source), type as String == imageType,
          let metadata = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = metadata[kCGImagePropertyPixelWidth] as? Int, width > 0,
          let height = metadata[kCGImagePropertyPixelHeight] as? Int, height > 0,
          width <= 16_777_216 / height else { return nil }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceThumbnailMaxPixelSize: min(1920, max(width, height)),
      kCGImageSourceShouldCacheImmediately: true
    ]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
    var output: CVPixelBuffer?
    let attributes: [CFString: Any] = [kCVPixelBufferIOSurfacePropertiesKey: [:] as [String: Any]]
    guard CVPixelBufferCreate(kCFAllocatorDefault, image.width, image.height, kCVPixelFormatType_32BGRA,
                              attributes as CFDictionary, &output) == kCVReturnSuccess, let output else { return nil }
    context.render(CIImage(cgImage: image), to: output)
    var format: CMVideoFormatDescription?
    guard CMVideoFormatDescriptionCreateForImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: output,
                                                       formatDescriptionOut: &format) == noErr, let format else { return nil }
    var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: CMClockGetTime(CMClockGetHostTimeClock()),
                                    decodeTimeStamp: .invalid)
    var sample: CMSampleBuffer?
    guard CMSampleBufferCreateReadyWithImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: output,
                                                   formatDescription: format, sampleTiming: &timing,
                                                   sampleBufferOut: &sample) == noErr, let sample else { return nil }
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true) {
      let entry = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
      CFDictionarySetValue(entry, Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
                           Unmanaged.passUnretained(kCFBooleanTrue).toOpaque())
    }
    return sample
  }
}
