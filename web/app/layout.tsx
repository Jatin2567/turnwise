import "./design.css";
import type { Metadata } from "next";
export const metadata: Metadata = {
  title: "Turnwise · Voice interviews",
  description:
    "Conduct structured voice interviews and review the evidence behind each answer.",
};
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
