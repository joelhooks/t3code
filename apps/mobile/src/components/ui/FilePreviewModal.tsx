import * as Dialog from "./Dialog";
import { requireNativeModule } from "expo";
import { useMessages, msg, useGT } from "gt-react-native";
import { use, useEffect, useEffectEvent, useId, useRef, useState } from "react";

import {
  ScrawlImageMarkupContext,
  ScrawlMarkupThreadContext,
} from "../../features/files/scrawl/scrawlImageMarkupContext";
import type {
  FilePreviewImage,
  FilePreviewModalProps,
  FilePreviewViewerProps,
} from "./FilePreviewModal.types";
import { FilePreviewSession } from "./FilePreviewSession";

export type {
  FilePreviewItem,
  FilePreviewSource,
  ResolvedFilePreviewSource,
} from "./FilePreviewModal.types";

interface NativeImageViewerMarkupResult {
  readonly action: "markup";
  readonly uri: string;
  readonly width: number;
  readonly height: number;
  readonly index: number;
  readonly title?: string;
}

function isNativeImageViewerMarkupResult(value: unknown): value is NativeImageViewerMarkupResult {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.action === "markup" &&
    typeof candidate.uri === "string" &&
    typeof candidate.width === "number" &&
    typeof candidate.height === "number" &&
    typeof candidate.index === "number"
  );
}

const NativeControls = requireNativeModule<{
  readonly supportsImageViewerMarkup?: boolean;
  presentFile(
    uri: string,
    name: string,
    sourceIdentifier: string,
    identifier: string,
    webLink: boolean,
  ): Promise<void>;
  presentFiles(
    uris: readonly (string | null)[],
    names: readonly string[],
    selectedIndex: number,
    sourceIdentifiers: readonly string[],
    identifier: string,
    canMarkup?: boolean,
  ): Promise<NativeImageViewerMarkupResult | null | undefined>;
  updateFile(identifier: string, index: number, uri: string | null): Promise<void>;
  dismissFile(identifier: string): Promise<void>;
  isFilePreviewFinished(identifier: string): boolean;
}>("T3NativeControls");

// Null tells the viewer an image failed; undefined means its URL has not arrived yet.
const nativeUri = (image: FilePreviewImage) => (image.failed ? null : image.uri);

function NativeFilePreview(props: FilePreviewViewerProps) {
  const m = useMessages();
  const readMessages = useEffectEvent(() => m);
  const gt = useGT();
  const identifier = useId();
  const imageMarkup = use(ScrawlImageMarkupContext);
  const threadOverride = use(ScrawlMarkupThreadContext);
  const markupThread = props.markupThread ?? threadOverride ?? imageMarkup?.thread ?? null;
  const readMarkupOffer = useEffectEvent(() => ({
    canMarkup:
      NativeControls.supportsImageViewerMarkup === true &&
      imageMarkup !== null &&
      (imageMarkup.joinedDictationActive ||
        (markupThread !== null && (imageMarkup.canMarkupThread?.(markupThread) ?? true))),
    openImageMarkup: imageMarkup?.openImageMarkup ?? null,
    markupThread,
  }));
  // Later URLs reach the native presentation through updateFile instead of presenting again.
  const [presented] = useState(props.source);
  const delivered = useRef<(string | null | undefined)[]>([]);
  const onRequestClose = useEffectEvent(props.onRequestClose);
  const onPresent = useEffectEvent((isFinished: () => boolean) => props.onPresent?.(isFinished));
  const onOpenError = useEffectEvent((error: unknown) => {
    if (props.onOpenError) props.onOpenError(error);
    else
      Dialog.alert(gt`Could not open preview`, gt`The file could not be loaded. Please try again.`);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- presents the native file preview and dismisses it on cleanup
  useEffect(() => {
    let canceled = false;
    let presentation: Promise<unknown>;
    const offer = readMarkupOffer();
    // Images hand over before every URL resolves; other files must download first so Quick Look can refuse them.
    if (presented.kind === "image") {
      const { images, selectedIndex } = presented;
      const uris = images.map((image) => image.uri ?? null);
      const names = images.map(
        (image) =>
          image.name ?? readMessages()(msg({ context: "noun, preview window title" })`Preview`),
      );
      const sourceIdentifiers = images.map((image) => image.sourceIdentifier ?? "");
      delivered.current = images.map((image) => image.uri);
      presentation =
        NativeControls.supportsImageViewerMarkup === true
          ? NativeControls.presentFiles(
              uris,
              names,
              selectedIndex,
              sourceIdentifiers,
              identifier,
              offer.canMarkup,
            )
          : NativeControls.presentFiles(uris, names, selectedIndex, sourceIdentifiers, identifier);
    } else {
      const { uri, name, sourceIdentifier, webLink } = presented;
      presentation = NativeControls.presentFile(
        uri,
        name ?? readMessages()(msg({ context: "noun, preview window title" })`Preview`),
        sourceIdentifier ?? "",
        identifier,
        webLink ?? false,
      );
    }
    onPresent(() => NativeControls.isFilePreviewFinished(identifier));
    void presentation
      .then((result) => {
        if (canceled || presented.kind !== "image" || !isNativeImageViewerMarkupResult(result)) {
          return;
        }
        const currentOffer = readMarkupOffer();
        currentOffer.openImageMarkup?.({
          uri: result.uri,
          width: result.width,
          height: result.height,
          name: result.title || presented.images[result.index]?.name,
          isTempCapture: true,
          thread: currentOffer.markupThread,
        });
      })
      .catch((error: unknown) => {
        if (!canceled) onOpenError(error);
      })
      .finally(() => {
        if (!canceled) onRequestClose();
      });
    return () => {
      canceled = true;
      void NativeControls.dismissFile(identifier).catch(() => undefined);
    };
  }, [presented, identifier]);

  const images = props.source.kind === "image" ? props.source.images : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands image URLs that resolve after opening to the native viewer
  useEffect(() => {
    images?.forEach((image, index) => {
      const uri = nativeUri(image);
      if (uri === undefined || delivered.current[index] === uri) return;
      delivered.current[index] = uri;
      void NativeControls.updateFile(identifier, index, uri).catch(() => undefined);
    });
  }, [images, identifier]);

  return null;
}

/** Shows images, PDFs and documents full screen in the native viewer (Android: FilePreviewModal.android.tsx). */
export function FilePreviewModal(props: FilePreviewModalProps) {
  return <FilePreviewSession {...props} progressiveGallery Viewer={NativeFilePreview} />;
}
