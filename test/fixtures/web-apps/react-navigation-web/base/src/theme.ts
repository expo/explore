import { useColorScheme, useWindowDimensions } from "react-native";

export function usePalette() {
  const dark = useColorScheme() === "dark";
  const { width } = useWindowDimensions();
  return {
    dark,
    compact: width <= 600,
    text: dark ? "#f8fafc" : "#111827",
    muted: dark ? "#cbd5e1" : "#4b5563",
    card: dark ? "#1f2937" : "#f3f4f6",
    accent: dark ? "#f472b6" : "#be185d",
  };
}
