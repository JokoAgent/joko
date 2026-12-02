export const PARTNER_NETWORK_HTML_LIMIT = 2 * 1024 * 1024;
export interface PartnerNetworkHtmlPreview {
  open(request: { readonly requestId: string; readonly name: string; readonly bytes: Uint8Array }): Promise<boolean>;
  renew(requestId: string): Promise<boolean>;
  close(requestId: string): Promise<void>;
}
export function partnerNetworkHtmlName(name: string): boolean {
  return typeof name === "string" && name.length <= 255 && !/[\\/\u0000-\u001f\u007f]/u.test(name) && /\.html?$/iu.test(name);
}
