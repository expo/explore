import { useColorScheme, useWindowDimensions } from "react-native";

export function useTheme() {
  const dark = useColorScheme() === "dark";
  const { width } = useWindowDimensions();
  return {
    dark,
    columns: width <= 600 ? 1 : width <= 1024 ? 2 : 3,
    text: dark ? "#f8fafc" : "#0f172a",
    muted: dark ? "#cbd5e1" : "#475569",
    card: dark ? "#1e293b" : "#f1f5f9",
    hero: dark ? "#0c4a6e" : "#e0f2fe",
    accent: dark ? "#38bdf8" : "#0369a1",
  };
}
