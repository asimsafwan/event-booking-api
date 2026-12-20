const endpoints: [string, string, string][] = [
  ["POST", "/api/auth/signup", "public: { name, email, password, role: organizer | customer }"],
  ["POST", "/api/auth/login", "public: { email, password } -> token"],
  ["GET", "/api/me", "any signed-in user"],
  ["GET", "/api/events", "public: browse upcoming events (?q, from, to, limit, cursor)"],
  ["GET", "/api/events/:id", "public"],
  ["POST", "/api/events", "organizer: create an event"],
  ["PATCH", "/api/events/:id", "organizer (owner): update; emails every booked customer"],
  ["DELETE", "/api/events/:id", "organizer (owner): cancel; emails every booked customer"],
  ["GET", "/api/organizer/events", "organizer: my events"],
  ["GET", "/api/events/:id/bookings", "organizer (owner): who booked + oversell check"],
  ["POST", "/api/events/:id/bookings", "customer: book tickets { quantity }; emails a confirmation"],
  ["POST", "/api/naive/events/:id/bookings", "customer: the naive baseline, kept for the stress test"],
  ["GET", "/api/bookings", "customer: my bookings"],
  ["GET", "/api/bookings/:id", "customer (owner): one booking + its email jobs"],
  ["DELETE", "/api/bookings/:id", "customer (owner): cancel, seats are returned"],
  ["GET", "/api/health", "public: database check"],
];

export default function Home() {
  return (
    <main style={{ fontFamily: "ui-monospace, monospace", maxWidth: 900, margin: "40px auto", padding: "0 20px", lineHeight: 1.5 }}>
      <h1 style={{ fontFamily: "system-ui" }}>Event Booking API</h1>
      <p style={{ fontFamily: "system-ui" }}>
        JSON API. Send <code>Authorization: Bearer &lt;token&gt;</code> from signup/login. See the README for design notes and load-test results.
      </p>
      <table style={{ borderCollapse: "collapse", width: "100%" }}>
        <tbody>
          {endpoints.map(([m, p, d]) => (
            <tr key={m + p} style={{ borderTop: "1px solid #ddd" }}>
              <td style={{ padding: "6px 12px 6px 0", fontWeight: 700 }}>{m}</td>
              <td style={{ padding: "6px 12px 6px 0" }}>{p}</td>
              <td style={{ padding: 6, fontFamily: "system-ui", color: "#555" }}>{d}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}
