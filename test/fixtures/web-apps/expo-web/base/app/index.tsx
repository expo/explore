import { Link } from "expo-router";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { useTheme } from "../lib/theme";

export default function HomeScreen() {
  const theme = useTheme();
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <View style={[styles.hero, { backgroundColor: theme.hero }]} testID="home-hero">
        <Text role="heading" aria-level={1} style={[styles.title, { color: theme.text }]}>Expo Web Home</Text>
        <Text style={{ color: theme.muted, fontSize: 18 }}>Expo Router rendered by react-native-web.</Text>
        <Link href="/explore" style={[styles.button, { backgroundColor: theme.accent }]} testID="open-explore">Open Explore</Link>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 24, maxWidth: 1200, width: "100%", alignSelf: "center" },
  hero: { borderRadius: 16, padding: 32, gap: 12 },
  title: { fontSize: 36, fontWeight: "700" },
  button: { alignSelf: "flex-start", color: "#ffffff", paddingHorizontal: 18, paddingVertical: 10, borderRadius: 8, fontWeight: "600" },
});
