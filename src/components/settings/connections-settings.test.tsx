import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("next-intl", () => ({
  useLocale: () => "zh-CN",
}))

import { ConnectionsSettings } from "./connections-settings"

describe("ConnectionsSettings (ADB QR + WLAN + SSH + Endpoints)", () => {
  const origFetch = global.fetch

  beforeEach(() => {
    global.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("/api/custom/adb/status")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              adbAvailable: true,
              adbPath: "/usr/bin/adb",
              adbVersion: "Android Debug Bridge version 1.0.41",
              mdnsSupported: true,
              lanIps: [{ iface: "wlan0", address: "192.168.1.50" }],
              devices: [],
              mdnsServices: [],
              activeQr: null,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        )
      }
      if (url.includes("/api/custom/adb/qr/start")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              session: {
                id: "qr_test1",
                serviceName: "studio-codeg-test1",
                qrPayload: "WIFI:T:ADB;S:studio-codeg-test1;P:abc123456789;;",
                status: "waiting",
                message: "等待扫码…",
                pairedHost: null,
                pairedPort: null,
                connectedTarget: null,
                expiresAt: new Date(Date.now() + 120000).toISOString(),
                events: ["Listening"],
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        )
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            lanIps: [{ iface: "wlan0", address: "192.168.1.50" }],
            sshHosts: [],
            endpoints: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
    })
  })

  afterEach(() => {
    global.fetch = origFetch
    vi.clearAllMocks()
  })

  it("renders clear pairing vs connect port distinction and generates AOSP QR code", async () => {
    render(<ConnectionsSettings />)

    // Explicit guidance warning that pairing port != connect port
    expect(
      screen.getByText(/配对端口.*与.*连接端口.*是不一样的/)
    ).toBeInTheDocument()
    expect(screen.getByText(/配对端口（弹窗内）/)).toBeInTheDocument()
    expect(
      screen.getByText(/连接端口（无线调试主页面，非配对端口）/)
    ).toBeInTheDocument()

    // Switch to QR mode and generate QR code
    fireEvent.click(screen.getByRole("button", { name: /方式一：扫码配对连接/ }))
    fireEvent.click(screen.getByRole("button", { name: /生成配对二维码/ }))

    await waitFor(() => {
      expect(screen.getByText("studio-codeg-test1")).toBeInTheDocument()
    })
  })

  it("warns in QR mode when host adb lacks mDNS and offers one-click switch to Mode 2", async () => {
    global.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("/api/custom/adb/status")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              adbAvailable: true,
              adbPath: "/usr/bin/adb",
              adbVersion: "Version 34.0.5-debian",
              mdnsSupported: false,
              mdnsDetail: "mdns daemon unavailable",
              lanIps: [{ iface: "wlan0", address: "192.168.1.50" }],
              devices: [],
              mdnsServices: [],
              activeQr: null,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        )
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            lanIps: [],
            sshHosts: [],
            endpoints: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
    })

    render(<ConnectionsSettings />)
    await waitFor(() => {
      expect(screen.getByText("mDNS 未启用")).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole("button", { name: /方式一：扫码配对连接/ }))
    expect(screen.getByText(/检测到当前宿主机 adb 未启用 mDNS/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "切换到方式二" }))
    expect(screen.getByText(/第 1 步：WLAN 配对/)).toBeInTheDocument()
  })
})
