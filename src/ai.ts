import { bridge, unwrap, useClient } from "./client";

// The API key never reaches the settings file: it lives in this module for the
// current run only, exactly like the Subversion credentials.
let apiKey = "";
export const setAiKey = (value: string) => {
  apiKey = value.trim();
};
export const getAiKey = () => apiKey;
export interface AiResult {
  text: string;
  files: number;
  truncated: boolean;
  source: "staged" | "working";
}
export async function askAi(
  action: "commitMessage" | "review",
  workspaceId: string,
  options: { paths?: string[]; staged?: boolean } = {},
): Promise<AiResult> {
  const { aiBaseUrl, aiModel } = useClient.getState().settings;
  if (!aiBaseUrl.trim() || !aiModel.trim())
    throw new Error("请先在偏好设置的“AI 助手”中填写接口地址和模型");
  if (!apiKey)
    throw new Error("请先在偏好设置的“AI 助手”中填写 API 密钥");
  return unwrap(
    await bridge().ai({
      action,
      workspaceId,
      paths: options.paths,
      staged: options.staged,
      baseUrl: aiBaseUrl.trim(),
      model: aiModel.trim(),
      apiKey,
    }),
  );
}
