import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useTheme } from "../lib/theme";

const PLACES = ["Lisbon", "Kyoto", "Seoul"];

export default function ExploreScreen() {
  const theme = useTheme();
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text role="heading" aria-level={1} style={[styles.title, { color: theme.text }]}>Explore places</Text>
      <View style={[styles.grid, { flexDirection: theme.columns === 1 ? "column" : "row" }]} testID="place-grid">
        {PLACES.map(place => (
          <View key={place} style={[styles.card, { backgroundColor: theme.card }]} testID={`place-${place.toLowerCase()}`}>
            <Text style={[styles.cardTitle, { color: theme.text }]}>{place}</Text>
            <Text style={{ color: theme.muted }}>Top rated city guide</Text>
          </View>
        ))}
      </View>
      <Pressable accessibilityRole="button" style={[styles.button, { backgroundColor: theme.accent }]} testID="explore-cta">
        <Text style={styles.buttonText}>Save trip</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 24, gap: 16, maxWidth: 1200, width: "100%", alignSelf: "center" },
  title: { fontSize: 32, fontWeight: "700" },
  grid: { gap: 16 },
  card: { flex: 1, borderRadius: 12, padding: 24, minHeight: 120 },
  cardTitle: { fontSize: 22, fontWeight: "700", marginBottom: 8 },
  button: { alignSelf: "flex-start", borderRadius: 8, paddingHorizontal: 18, paddingVertical: 10 },
  buttonText: { color: "#ffffff", fontWeight: "600" },
});
