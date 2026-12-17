import { Link, Stack } from "expo-router";
import { StyleSheet, View, useColorScheme } from "react-native";

export default function RootLayout() {
  const dark = useColorScheme() === "dark";
  return (
    <View style={[styles.root, { backgroundColor: dark ? "#0f172a" : "#ffffff" }]}>
      <View style={[styles.nav, { borderBottomColor: dark ? "#334155" : "#e2e8f0" }]} accessibilityRole="navigation">
        <Link href="/" style={[styles.link, { color: dark ? "#38bdf8" : "#0369a1" }]} testID="nav-home">Home</Link>
        <Link href="/explore" style={[styles.link, { color: dark ? "#38bdf8" : "#0369a1" }]} testID="nav-explore">Explore</Link>
        <Link href="/profile" style={[styles.link, { color: dark ? "#38bdf8" : "#0369a1" }]} testID="nav-profile">Profile</Link>
      </View>
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: dark ? "#0f172a" : "#ffffff" } }}>
        <Stack.Screen name="index" options={{ title: "Home" }} />
        <Stack.Screen name="explore" options={{ title: "Explore" }} />
        <Stack.Screen name="profile" options={{ title: "Profile" }} />
      </Stack>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  nav: { flexDirection: "row", gap: 16, paddingHorizontal: 24, paddingVertical: 16, borderBottomWidth: 1 },
  link: { fontSize: 16, fontWeight: "600" },
});
