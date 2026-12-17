import { Link } from "@react-navigation/native";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { usePalette } from "../theme";

export default function HomeScreen() {
  const palette = usePalette();
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text role="heading" aria-level={1} style={[styles.title, { color: palette.text }]}>React Navigation Home</Text>
      <Text style={{ color: palette.muted, fontSize: 18 }}>A native stack rendered on the web.</Text>
      <View style={[styles.links, { flexDirection: palette.compact ? "column" : "row" }]}>
        <Link screen="Feed" params={{}} style={[styles.link, { backgroundColor: palette.accent }]} testID="open-feed">Open feed</Link>
        <Link screen="Settings" params={{}} style={[styles.link, { backgroundColor: palette.accent }]} testID="open-settings">Open settings</Link>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 24, gap: 16 },
  title: { fontSize: 34, fontWeight: "700" },
  links: { gap: 12 },
  link: { color: "#ffffff", paddingHorizontal: 18, paddingVertical: 10, borderRadius: 8, fontWeight: "600" },
});
