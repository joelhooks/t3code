import { KeyboardController } from "react-native-keyboard-controller";

/** React Native's Keyboard.dismiss() only blurs its own TextInputs; the native composer ignores it. */
export function dismissKeyboard(): void {
  void KeyboardController.dismiss();
}
