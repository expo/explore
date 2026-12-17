import { useState } from "react";

export default function Settings() {
  const [notifications, setNotifications] = useState(true);
  return (
    <section data-testid="settings-panel">
      <h1>Settings</h1>
      <label className="setting">
        <input type="checkbox" checked={notifications} onChange={event => setNotifications(event.target.checked)} data-testid="toggle-notifications" />
        Email notifications
      </label>
      <button className="button" type="button" data-testid="save-settings">Save settings</button>
    </section>
  );
}
