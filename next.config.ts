import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,
  // Emit a self-contained server bundle for containerized AWS deploys
  // (App Runner / ECS Fargate). See deploy/aws.md.
  output: "standalone",
};

export default nextConfig;
