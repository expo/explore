import { ScrollView, StyleSheet, Text, View } from "react-native";
import { useTheme } from "../lib/theme";

export default function ProfileScreen() {
  const theme = useTheme();
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text role="heading" aria-level={1} style={[styles.title, { color: theme.text }]}>Your profile</Text>
      <View style={[styles.card, { backgroundColor: theme.card }]} testID="profile-card">
        <Text style={[styles.name, { color: theme.text }]}>Avery Kim</Text>
        <Text style={{ color: theme.muted }}>avery@example.com</Text>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 24, gap: 16, maxWidth: 1200, width: "100%", alignSelf: "center" },
  title: { fontSize: 32, fontWeight: "700" },
  card: { borderRadius: 12, padding: 24, gap: 6 },
  name: { fontSize: 22, fontWeight: "700" },
});
