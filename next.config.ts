import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 移除 output: 'export' 以启用 API Routes 服务器模式
  distDir: 'dist',
  // 显式限定文件追踪根为项目目录。
  // 否则 Next 会向上查找 lockfile：部署机 /home/<user>/ 下若有游离的
  // package-lock.json，会把整个家目录（可能数百 GB）当作工作区根做文件追踪，
  // 构建时内存暴涨并 OOM。
  outputFileTracingRoot: process.cwd(),
  images: {
    unoptimized: true,
  },
  // pi 底座是 ESM + 动态 import('node:fs') 的服务端库：
  // 打成 webpack chunk 会把 node: 内置模块解析失败（构建期报 Cannot find module 'node:fs'），
  // 交给 Node 运行时按原样 require/import 即可。
  serverExternalPackages: [
    '@earendil-works/pi-ai',
    '@earendil-works/pi-agent-core',
    '@earendil-works/pi-coding-agent',
  ],
  // 配置webpack以处理服务器端模块
  webpack: (config, { isServer }) => {
    if (!isServer) {
      // 客户端构建时排除服务器端模块
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        net: false,
        tls: false,
        crypto: false,
        stream: false,
        path: false,
        os: false,
        child_process: false,
      };
    } else {
      // 服务器端构建时排除二进制模块
      config.externals = config.externals || [];
      if (Array.isArray(config.externals)) {
        config.externals.push(
          'ssh2',
          'node-ssh',
          'cpu-features'
        );
      }
    }
    return config;
  },
};

export default nextConfig;
