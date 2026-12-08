Pod::Spec.new do |s|
  s.name = 'JokoWatchVoice'
  s.version = '0.1.0'
  s.summary = 'WatchConnectivity realtime voice relay and IMA-ADPCM codec for Joko Apple Watch companion.'
  s.description = s.summary
  s.license = 'MIT'
  s.author = 'Joko'
  s.homepage = 'https://joko.app'
  s.source = { :path => '.' }
  s.platforms = { :ios => '16.4' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks = 'WatchConnectivity'
  s.source_files = '**/*.swift'
end
