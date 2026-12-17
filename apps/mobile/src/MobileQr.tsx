import { useMemo } from 'react';
import Svg, { Rect } from 'react-native-svg';
import qrcode from 'qrcode-generator';

export function MobileQr({ value, label }: { readonly value: string; readonly label: string }) {
  const qr = useMemo(() => { const result = qrcode(0, 'M'); result.addData(value); result.make(); return result; }, [value]);
  const size = qr.getModuleCount();
  return <Svg accessibilityLabel={label} width="100%" height={240} viewBox={`0 0 ${size + 8} ${size + 8}`}>
    <Rect width={size + 8} height={size + 8} fill="white" />
    {Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => qr.isDark(y, x) ? <Rect key={`${x}-${y}`} x={x + 4} y={y + 4} width={1} height={1} fill="black" /> : null))}
  </Svg>;
}
