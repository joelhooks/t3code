Pod::Spec.new do |s|
  s.name = 'T3TouchSudo'
  s.version = '1.0.0'
  s.summary = 'Shows one root command and signs it with Touch ID.'
  s.author = 'T3 Tools'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.swift_version = '5.9'
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
  s.frameworks = 'CryptoKit', 'LocalAuthentication', 'Security', 'UIKit'
end
