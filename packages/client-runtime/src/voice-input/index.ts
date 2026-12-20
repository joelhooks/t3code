export {
  dictationTrace,
  summarizeDictationTrace,
  formatDictationTraceReport,
  type DictationRun,
  type DictationContext,
  type CleanupModelState,
  type CleanupPath,
} from "./dictationTrace.ts";
export {
  prepareMobileSpeechCleanup,
  type JexCleanup,
  type JexCleanupResult,
} from "./mobileCleanup.ts";
export {
  VoiceInputController,
  resolveVoiceInputState,
  MICROPHONE_PERMISSION_ERROR,
  voiceInputBlocksSubmission,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceInputErrorCode,
  type VoiceInputFailure,
  type VoiceInputPhase,
  type VoiceInputState,
  type VoiceRecorder,
  type VoiceRecordingHandler,
  type VoiceRecorderStatus,
} from "./controller.ts";
export {
  cancelEnvironmentSpeechModelDownload,
  downloadEnvironmentSpeechModel,
  getEnvironmentSpeechModels,
  getCloudSpeechKeys,
  getCloudSpeechModels,
  requireCloudSpeechKey,
  setCloudSpeechKey,
  startOpenRouterSignIn,
  finishOpenRouterSignIn,
  getOpenRouterSignInStatus,
  transcribeCloudPcm,
  getEnvironmentSpeechStatus,
  getEnvironmentSpeechStreamUrl,
  getSpeechModelDownloadOutcome,
  installEnvironmentSpeechModel,
  linkEnvironmentSpeechModels,
  postProcessEnvironmentTranscript,
  removeEnvironmentSpeechModel,
  selectEnvironmentSpeechModel,
  prewarmEnvironmentSpeech,
  unloadEnvironmentSpeechModel,
  transcribeEnvironmentPcm,
  updateEnvironmentSpeechAcceleration,
  updateEnvironmentSpeechModelUnloadTimeout,
} from "./environment.ts";
export {
  activeAudioChoice,
  AudioChoice,
  AudioDestination,
  AudioGrant,
  pendingAudioGrant,
  VOICE_AUDIO_GRANT_STORAGE_KEY,
  voiceAudioGrantSavedKey,
} from "./destination.ts";
export { VoiceInputMeter } from "./meter.ts";
export { observeVoiceRibbon, type VoiceRibbonFrame } from "./ribbonAnimation.ts";
export { openSpeechStream } from "./stream.ts";
export {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type PreparedVoiceTranscription,
  type VoiceStreamingSession,
  type VoiceTranscriber,
  type VoiceTranscriptionErrorCode,
  type VoiceTranscriptionOptions,
  type VoiceTranscriptSegment,
} from "./transcription.ts";

export {
  cancelSpeechSynthesisModelDownload,
  downloadSpeechSynthesisModel,
  getSpeechSynthesisModels,
  getSpeechSynthesisTimings,
  isSpeechModelBusyError,
  speechModelDownloadErrorDetail,
  speakSpeechMath,
  linkSpeechSynthesisModels,
  prepareSpeechSynthesis,
  removeSpeechSynthesisModel,
  startSpeechSynthesis,
} from "./environment.ts";
export {
  advanceVoiceScope,
  formatVoiceElapsed,
  INITIAL_VOICE_SCOPE_LEVEL,
  projectVoiceRibbon,
  projectVoiceScope,
  voiceRibbonSvgPath,
  type VoiceRibbonGeometry,
  type VoiceRibbonPoint,
  type VoiceScopeGeometry,
  type VoiceScopeLevel,
} from "./scope.ts";
