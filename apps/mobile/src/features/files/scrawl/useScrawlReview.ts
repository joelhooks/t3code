import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useLayoutEffect, useRef, useState } from "react";

import * as Dialog from "../../../components/ui/Dialog";
import {
  useScrawlDelivery,
  type ScrawlDeliveryResult,
  type ScrawlPayload,
} from "./useScrawlDelivery";

type Review = { readonly payload: ScrawlPayload; readonly partial: boolean };

export function useScrawlReview(thread: ScopedThreadRef, onClose: (sent: boolean) => void) {
  const gt = useGT();
  const delivery = useScrawlDelivery(thread);
  const [review, setReview] = useState<Review | null>(null);
  const [status, setStatus] = useState<ScrawlDeliveryResult | "sending" | null>(null);
  const upload = useRef<AbortController | null>(null);
  const mounted = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an unmounted review must not dispatch after a pending upload
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      upload.current?.abort();
      upload.current = null;
    };
  }, []);

  const close = (sent: boolean) => {
    setReview(null);
    setStatus(null);
    onClose(sent);
  };

  const discard = (after?: () => void) => {
    if (upload.current) return;
    void Dialog.confirm({
      title: gt`Discard walkthrough?`,
      confirmText: gt`Discard`,
      destructive: true,
      onConfirm: () => {
        if (!mounted.current || upload.current) return;
        close(false);
        after?.();
      },
    });
  };

  const send = async () => {
    if (!review || !delivery.canSend || upload.current) return;
    const controller = new AbortController();
    upload.current = controller;
    setStatus("sending");
    const result = await delivery.send(review.payload, controller.signal);
    if (upload.current !== controller) return;
    upload.current = null;
    if (result === "sent") close(true);
    else setStatus(result);
  };

  return {
    canSend: delivery.canSend,
    threadTitle: delivery.threadTitle,
    open: setReview,
    discard,
    props: review && {
      ...review,
      canSend: delivery.canSend,
      threadTitle: delivery.threadTitle,
      shared: delivery.guestShare !== null,
      status,
      onRemove: (uri: string) => {
        if (upload.current || status === "unconfirmed") return;
        setReview({
          ...review,
          payload: {
            ...review.payload,
            frames: review.payload.frames.filter((frame) => frame.uri !== uri),
          },
        });
      },
      onDiscard: () => discard(),
      onSend: () => void send(),
    },
  };
}
