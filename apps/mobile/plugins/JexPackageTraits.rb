require "xcodeproj"

reference = Xcodeproj::Project::Object::XCRemoteSwiftPackageReference
reference.send(:attribute, :traits, Array) unless reference.method_defined?(:traits)
