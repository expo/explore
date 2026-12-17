import { ScrollView, StyleSheet, Text, View } from "react-native";
import { usePalette } from "../theme";

const POSTS = ["Shipped dark mode", "New onboarding flow", "Faster builds"];

export default function FeedScreen() {
  const palette = usePalette();
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <View style={[styles.banner, { backgroundColor: palette.dark ? "#7c2d12" : "#fed7aa" }]} accessibilityLabel="Breaking product news banner" testID="feed-banner">
        <Text role="heading" aria-level={1} style={[styles.title, { color: palette.text }]}>Breaking product news</Text>
      </View>
      {POSTS.map(post => (
        <View key={post} style={[styles.card, { backgroundColor: palette.card }]}>
          <Text style={{ color: palette.text, fontSize: 18 }}>{post}</Text>
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 24, gap: 12 },
  banner: { borderRadius: 12, padding: 24 },
  title: { fontSize: 30, fontWeight: "700" },
  card: { borderRadius: 10, padding: 18 },
});
