interface RootFontProps {
  variable: `--font-${string}`;
  font: { style: { fontFamily: string } };
}

export function RootFont({ variable, font }: RootFontProps) {
  return (
    <style href={variable} precedence="font">
      {`:root{${variable}:${font.style.fontFamily}}`}
    </style>
  );
}
