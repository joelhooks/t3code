import { createFileRoute } from "@tanstack/react-router";

import { DecisionInboxDeepLinkRedirect } from "../components/decision-inbox/DecisionInboxDeepLinkRedirect";

export const Route = createFileRoute("/_chat/inbox/$environmentId_")({
  component: function InboxEnvironmentDeepLinkRoute() {
    const { environmentId } = Route.useParams();
    return <DecisionInboxDeepLinkRedirect environmentId={environmentId} />;
  },
});
