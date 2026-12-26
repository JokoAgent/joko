Pod::Spec.new do |s|
  s.name = 'JokoCarPlay'
  s.version = '0.1.0'
  s.summary = 'Optional Partner voice interface for CarPlay'
  s.author = 'Joko'
  s.homepage = 'https://joko.app'
  s.license = { :type => 'Apache-2.0', :file => '../../../third-party/partner-voice/LICENSE' }
  s.source = { :path => '.' }
  s.platforms = { :ios => '16.4' }
  s.swift_version = '5.0'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  if ENV['JOKO_MOBILE_CARPLAY'] == '1'
    s.source_files = 'JokoCarPlay*.swift'
    s.frameworks = 'CarPlay', 'AVFoundation', 'NaturalLanguage', 'ImageIO', 'Security'
    s.resource_bundles = { 'JokoCarPlay' => ['*.lproj/*.strings'] }
  else
    s.source_files = 'Disabled.swift', 'JokoCarPlayCredentialAccess.swift'
    s.frameworks = 'Security'
  end
end
