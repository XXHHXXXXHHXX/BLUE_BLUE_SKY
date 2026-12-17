import type { Metadata } from "next";
import { ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import "../src/styles/global.css";
import "../src/styles/endfield.css";
import "react-grid-layout/css/styles.css";
import AppLayout from "../src/components/layout/AppLayout";
import endfieldTheme from "../src/styles/antdTheme";
import AntdRegistry from "../src/components/AntdRegistry";

export const metadata: Metadata = {
  title: "蓝天系统 - 电源域监控",
  description: "蓝天系统 - 电源域监控平台",
  icons: {
    icon: [
      { url: "/icon.png", type: "image/png" },
      { url: "/favicon.ico", type: "image/x-icon" },
    ],
    apple: "/apple-icon.png",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN">
      <body className="ef-skin">
        <AntdRegistry>
          <ConfigProvider locale={zhCN} theme={endfieldTheme}>
            <AppLayout>{children}</AppLayout>
          </ConfigProvider>
        </AntdRegistry>
      </body>
    </html>
  );
}
