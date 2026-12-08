Pod::Spec.new do |s|
  s.name = 'JokoShortcuts'
  s.version = '0.1.0'
  s.summary = 'Native bridge and App Group catalog for Joko iOS App Intents, Shortcuts, and Control Center controls.'
  s.description = s.summary
  s.license = 'MIT'
  s.author = 'Joko'
  s.homepage = 'https://joko.app'
  s.source = { :path => '.' }
  s.platforms = { :ios => '16.4' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks = 'AppIntents', 'WidgetKit'
  s.source_files = '**/*.swift'
end
