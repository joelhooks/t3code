Pod::Spec.new do |s|
  s.name = 'T3JexCleanup'
  s.version = '1.0.0'
  s.summary = 'On-device dictation cleanup with the Hex v3 tagger.'
  s.author = 'T3 Tools'
  s.homepage = 'https://github.com/joelhooks/hex-joel'
  s.license = { :type => 'MIT', :file => 'CleanupV3/LICENSE' }
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.swift_version = '6.0'
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.swift'
  s.frameworks = 'CoreML', 'CryptoKit', 'Network', 'UIKit'
  s.library = 'z'
end
