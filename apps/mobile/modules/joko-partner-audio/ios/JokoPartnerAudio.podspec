Pod::Spec.new do |s|
  s.name = 'JokoPartnerAudio'
  s.version = '0.1.0'
  s.summary = 'Full-duplex audio for paired Partner calls'
  s.author = 'Joko'
  s.homepage = 'https://joko.app'
  s.license = { :type => 'Apache-2.0', :file => '../../../third-party/partner-voice/LICENSE' }
  s.source = { :path => '.' }
  s.platforms = { :ios => '16.4' }
  s.swift_version = '5.0'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES', 'SWIFT_COMPILATION_MODE' => 'wholemodule' }
  s.source_files = '**/*.{h,m,swift}'
  s.private_header_files = 'JokoPartnerPlaybackSpan.h'
end
