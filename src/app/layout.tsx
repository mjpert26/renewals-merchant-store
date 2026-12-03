import type { Metadata, Viewport } from "next";
import { DM_Sans, Sora } from "next/font/google";
import { Toaster } from "sonner";
import "./globals.css";

// Brand typefaces from bigthinkcapital.com: Sora for display, DM Sans for text.
const sora = Sora({
  variable: "--font-sora",
  subsets: ["latin"],
  display: "swap",
});

const dmSans = DM_Sans({
  variable: "--font-dm-sans",
  subsets: ["latin"],
  display: "swap",
});

export const metadata: Metadata = {
  title: { default: "Big Think Rewards", template: "%s · Big Think Rewards" },
  description: "Earn points every time your business is funded with Big Think Capital, and redeem them for rewards.",
};

export const viewport: Viewport = {
  themeColor: "#07101f",
  colorScheme: "dark",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sora.variable} ${dmSans.variable} h-full antialiased`}>
      <body className="min-h-full font-sans">
        {children}
        <Toaster
          theme="dark"
          position="top-center"
          toastOptions={{
            classNames: {
              toast: "!bg-surface-2 !border !border-line-strong !text-ink !rounded-2xl !shadow-pop",
              description: "!text-ink-2",
            },
          }}
        />
      </body>
    </html>
  );
}
