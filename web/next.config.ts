import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "res.cloudinary.com",
      },
      {
        protocol: "https",
        hostname: "placehold.co",
      },
      {
        protocol: "https",
        hostname: "images.unsplash.com",
      },
      {
        protocol: "https",
        hostname: "via.placeholder.com",
      },
    ],
  },
  // Ensure proper TypeScript compilation
  typescript: {
    tsconfigPath: "./tsconfig.json",
  },
  experimental: {
    optimizePackageImports: ["lucide-react", "date-fns"],
    serverActions: {
      allowedOrigins: [
        "localhost:3000",
        "localhost:5000",
        "bluewaste-system.onrender.com",
        "*.onrender.com",
        "*.vercel.app",
      ],
      bodySizeLimit: "10mb",
    },
  },
};

export default nextConfig;
