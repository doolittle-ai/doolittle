export type BranchAgent = "hermes" | "openclaw";
export type BranchProfile = "auto" | "full" | "text";
export type BranchScope = {
  botId: string;
  sessionId: string;
  projectId?: string;
};
export type BranchRequest = BranchScope &
  (
    | { action: "list" }
    | { action: "delete"; id: string }
    | { action: "cancel"; requestId: string }
    | {
        action: "send";
        requestId: string;
        agent: BranchAgent;
        profile?: BranchProfile;
        text: string;
        parentId?: string;
      }
  );
export interface Branch {
  id: string;
  parentId?: string;
  agent: BranchAgent;
  text: string;
  reply: string;
  web?: import("@doolittle/contracts/web-lookup").WebEvidence;
  memoryId?: string;
  memory?: "saved" | "skipped" | "unavailable" | "pending";
  status: "complete" | "interrupted" | "cancelled";
  createdAt: string;
}
