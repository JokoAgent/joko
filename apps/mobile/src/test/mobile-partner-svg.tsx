// Preserve the XML and native dimensions for mounted DOM assertions.
export function SvgXml({ xml, width, height }: { xml: string; width: number; height: number }) {
  return <svg data-portrait-xml={xml} width={width} height={height} />;
}
