import AppKit
import CoreGraphics
import Foundation

/// 将 1024×1024 原图按 Apple macOS HIG 圆角方框（continuous squircle）比例裁切、补柔和投影与细微玻璃边缘高光，
/// 输出 iconutil 所需的全套多分辨率 iconset（16pt ~ 512pt @1x/@2x）。
let args = CommandLine.arguments
guard args.count == 3 else {
    fputs("Usage: make-launcher-icon.swift <source-png> <output-iconset-dir>\n", stderr)
    exit(1)
}

let sourceURL = URL(fileURLWithPath: args[1])
let outputDir = URL(fileURLWithPath: args[2], isDirectory: true)
guard let sourceImage = NSImage(contentsOf: sourceURL),
      let cgImage = sourceImage.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    fputs("Failed to load source icon image: \(sourceURL.path)\n", stderr)
    exit(1)
}

try FileManager.default.createDirectory(at: outputDir, withIntermediateDirectories: true)

func renderIcon(pixelSize: Int) -> Data? {
    let size = CGFloat(pixelSize)
    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: pixelSize,
        pixelsHigh: pixelSize,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    ) else { return nil }

    NSGraphicsContext.saveGraphicsState()
    defer { NSGraphicsContext.restoreGraphicsState() }
    guard let nsCtx = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
    NSGraphicsContext.current = nsCtx
    let ctx = nsCtx.cgContext
    ctx.interpolationQuality = .high
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)

    let scale = size / 1024.0
    ctx.scaleBy(x: scale, y: scale)

    let tileRect = CGRect(x: 100, y: 100, width: 824, height: 824)
    let corner: CGFloat = 186
    let tilePath = CGPath(roundedRect: tileRect, cornerWidth: corner, cornerHeight: corner, transform: nil)

    if pixelSize >= 32 {
        ctx.saveGState()
        ctx.setShadow(
            offset: CGSize(width: 0, height: -18),
            blur: 34,
            color: CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.42)
        )
        ctx.addPath(tilePath)
        ctx.setFillColor(CGColor(srgbRed: 0.08, green: 0.08, blue: 0.10, alpha: 1))
        ctx.fillPath()
        ctx.restoreGState()
    }

    ctx.saveGState()
    ctx.addPath(tilePath)
    ctx.clip()
    ctx.draw(cgImage, in: tileRect)

    // 极细微玻璃内高光边，保证深色图标在深色通知栏和暗色桌面下轮廓依然利落
    let rimPath = CGPath(roundedRect: tileRect.insetBy(dx: 3, dy: 3), cornerWidth: corner - 3, cornerHeight: corner - 3, transform: nil)
    ctx.addPath(rimPath)
    ctx.setStrokeColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.16))
    ctx.setLineWidth(6)
    ctx.strokePath()
    ctx.restoreGState()

    return rep.representation(using: .png, properties: [:])
}

let scaleMark = "@"
let basePoints = [16, 32, 128, 256, 512]
let specs: [(String, Int)] = basePoints.flatMap { pt in
    [
        ("icon_\(pt)x\(pt).png", pt),
        ("icon_\(pt)x\(pt)\(scaleMark)2x.png", pt * 2),
    ]
}

for (filename, px) in specs {
    guard let data = renderIcon(pixelSize: px) else {
        fputs("Failed to render \(filename)\n", stderr)
        exit(1)
    }
    try data.write(to: outputDir.appendingPathComponent(filename))
}
