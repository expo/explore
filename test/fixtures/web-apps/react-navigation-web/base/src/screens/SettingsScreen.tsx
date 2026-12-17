import { useState } from "react";
import { ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { usePalette } from "../theme";

export default function SettingsScreen() {
  const palette = usePalette();
  const [enabled, setEnabled] = useState(true);
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text role="heading" aria-level={1} style={[styles.title, { color: palette.text }]}>Settings</Text>
      <View style={[styles.row, { backgroundColor: palette.card }]}>
        <Text style={{ color: palette.text, fontSize: 18 }}>Push notifications</Text>
        <Switch value={enabled} onValueChange={setEnabled} testID="toggle-push" accessibilityLabel="Push notifications" />
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 24, gap: 16 },
  title: { fontSize: 30, fontWeight: "700" },
  row: { borderRadius: 10, padding: 18, flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
});
