import { createFileRoute } from "@tanstack/react-router";

import { DecisionInboxDeepLinkRedirect } from "../components/decision-inbox/DecisionInboxDeepLinkRedirect";

export const Route = createFileRoute("/_chat/inbox/$environmentId/$itemId")({
  component: function InboxItemDeepLinkRoute() {
    const { environmentId, itemId } = Route.useParams();
    return <DecisionInboxDeepLinkRedirect environmentId={environmentId} itemId={itemId} />;
  },
});
