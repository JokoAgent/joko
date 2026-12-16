// Only inspect upstream diagnostics and stop codes. Conversation text, tool
// output and labels quoted in unrelated errors cannot establish a boundary.
const stopReasons = new Set([
  "refusal", "content_filter", "safety", "prohibited_content", "blocklist", "spii", "sensitive",
  "image_safety", "image_prohibited_content", "model_armor", "jailbreak", "guardrail_intervened"
]);
const errorCodes = new Set([
  "content_policy_violation", "safety_violation", "moderation_blocked", "cyber_policy_violation", "cyberpolicy",
  "misalignment_policy_violation", "misalignmentpolicyviolation", "bio_policy_violation", "content_filter",
  "content_filtering", "content_filter_error", "contentfilter", "responsibleaipolicyviolation", "prohibited_content",
  "image_prohibited_content", "model_armor", "jailbreak", "guardrail_intervened", "datainspectionfailed",
  "data_inspection_failed", "sensitivecontentdetected", "sensitive_content_detected", "input_sensitive",
  "output_sensitive", "reasoning_extraction"
]);

export function isSafetyRefusalCode(code: unknown): boolean {
  return typeof code === "string" && ["CONTENT_POLICY", "CONTENT_FILTER", "POLICY_VIOLATION"].includes(code.trim().toUpperCase());
}

export function isProviderRefusalStop(value: unknown): boolean {
  return typeof value === "string" && stopReasons.has(value.trim().toLowerCase());
}

const diagnosticPrefixes = [
  /^(?:(?:azure )?openai |anthropic |google |gemini |vertex ai |bedrock |dashscope )?api error\b/iu,
  /^(?:\[?(?:GoogleGenerativeAI|VertexAI) Error\]?|SDK API request failed|SDK error|Request rejected|stream disconnected before completion|litellm\.\w+Error|Error(?=\s*:))/iu,
  /^(?:(?:unexpected status|HTTP(?: status)?)\s*:?\s*)?\(?[1-5]\d\d\b\)?(?: (?:bad request|forbidden|unprocessable entity))?/iu
];
const refusalMessages = [
  /^(?:(?:claude|opus|sonnet|haiku)\b[^'’\r\n]{0,40}|our|the model)(?:['’]s)? safeguards? (?:flagged|blocked|stopped) this (?:message|request|response)\b/iu,
  /^this request was (?:flagged for (?:possible|potential) (?:cybersecurity|cbrn|biological|biosecurity|safety) risk|blocked as it seems to violate anthropic(?:['’]s)? terms of service)\b/iu,
  /^(?:the model provider blocked this response under its safety policy|the model refused to complete the request)\.?$/iu,
  /^(?:invalid prompt:\s*)?(?:your prompt|your request|this request|the response|the output) (?:was )?(?:rejected as a result of our safety system|blocked by our safety system|flagged as potentially violating our usage polic(?:y|ies)|violates our usage polic(?:y|ies)|filtered due to the prompt triggering Azure OpenAI(?:['’]s)? content management policy)\b/iu,
  /^invalid prompt:\s*we(?:['’]ve| have) limited access to this content for safety reasons\b/iu,
  /^openai(?:['’]s)? safety system (?:has )?blocked the output stream\b[^\r\n]*\bsafety_violation\b/iu,
  /^\[?(?:content_policy_violation|moderation_blocked|cyber_policy_violation|misalignment_policy_violation|responsibleaipolicyviolation|datainspectionfailed|sensitivecontentdetected|reasoning_extraction)\]?(?:\s*[:.—-]|$)/iu,
  /^(?:(?:the |your )?(?:response|candidate|prompt|request|input|output) was blocked (?:due to|by) (?:FinishReason\.)?|FinishReason\.)(?:safety|prohibited[_ ]content|blocklist|spii|image[_ ]safety|image[_ ]prohibited[_ ]content|model[_ ]armor|jailbreak|content filtering|a guardrail)\b/iu,
  /^(?:output blocked by content filtering policy|content exists risk|(?:input|output) data may contain inappropriate content|the request was rejected because it was considered high risk|the (?:request failed|response was blocked) because the (?:input|output) text may contain sensitive information)\b/iu,
  /^系统检测到输入或生成内容可能包含不安全或敏感内容/u
];

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Match only known error envelope fields, including nested JSON from API
 * gateways. The raw payload never leaves the adapter. */
export function isProviderRefusalError(diagnostic: unknown): boolean {
  let remaining = 512;
  function match(value: unknown, depth: number): boolean {
    if (depth > 10 || value == null || --remaining < 0) return false;
    if (typeof value === "string") {
      if (value.length > 64_000) return false;
      let body = value.trim().replace(/\((?:HTTP \d{3}|connection error)(?:, retry \d+\/\d+)?\)$/iu, "").trimEnd();
      for (let count = 0; count < 8; count++) {
        const prefix = diagnosticPrefixes.find(pattern => pattern.test(body));
        if (!prefix) break;
        body = body.replace(prefix, "").replace(/^\s*[:·—-]?\s*/u, "");
      }
      if (body.startsWith("{") && body.endsWith("}")) {
        try { return match(JSON.parse(body), depth + 1); } catch { return false; }
      }
      const reason = /^(?:Provider (?:finish_reason|stopped with)|Response incomplete):\s*(\w+)$/iu.exec(body);
      return isProviderRefusalStop(reason?.[1]) || refusalMessages.some(pattern => pattern.test(body));
    }
    if (!object(value)) return false;
    if (value["subtype"] === "model_refusal_no_fallback") return true;
    for (const key of ["api_refusal_category", "apiRefusalCategory"]) {
      const category = value[key];
      if (typeof category === "string" && category.trim()) return true;
    }
    for (const key of ["stop_details", "stopDetails"]) {
      const details = value[key], type = object(details) && details["type"];
      if (typeof type === "string" && type.trim().toLowerCase() === "refusal") return true;
    }
    for (const key of ["code", "type", "decline_code"]) {
      const code = value[key];
      if (typeof code === "string" && errorCodes.has(code.trim().toLowerCase())) return true;
    }
    for (const key of ["finish_reason", "finishReason", "stop_reason", "stopReason", "blockReason", "block_reason"]) {
      if (isProviderRefusalStop(value[key])) return true;
    }
    for (const key of ["content_filter_results", "content_filter_result"]) {
      const filters = value[key];
      if (object(filters) && Object.values(filters).some(filter => object(filter) && filter["filtered"] === true)) return true;
    }
    for (const key of ["error", "innererror", "promptFeedback", "prompt_feedback", "data", "message", "detail"]) {
      if (match(value[key], depth + 1)) return true;
    }
    for (const key of ["candidates", "choices"]) {
      const entries = value[key];
      if (Array.isArray(entries) && entries.slice(0, 64).some(entry => match(entry, depth + 1))) return true;
    }
    return false;
  }
  return match(diagnostic, 0);
}
