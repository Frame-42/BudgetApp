Pod::Spec.new do |s|
  s.name           = 'ICloudSync'
  s.version        = '0.1.0'
  s.summary        = "CloudKit private-database bridge for Budget's sync engine"
  s.description    = s.summary
  s.license        = 'UNLICENSED'
  s.author         = 'Budget'
  s.homepage       = 'https://example.invalid'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'CloudKit'

  s.source_files = '**/*.{h,m,swift}'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
