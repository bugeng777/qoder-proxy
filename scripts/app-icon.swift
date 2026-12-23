import AppKit
let target = URL(fileURLWithPath: CommandLine.arguments[1])
for size in [16,32,128,256,512] {
    for scale in [1,2] {
        let n = CGFloat(size * scale)
        let rep = NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:Int(n),pixelsHigh:Int(n),bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep:rep)
        let ctx = NSGraphicsContext.current!.cgContext
        ctx.scaleBy(x:n/1024,y:n/1024)
        let box = NSBezierPath(roundedRect:NSRect(x:88,y:88,width:848,height:848),xRadius:196,yRadius:196)
        let mint = NSColor(srgbRed:0.26,green:1,blue:0.83,alpha:1)
        NSGradient(starting:NSColor(srgbRed:0.04,green:0.09,blue:0.23,alpha:1),ending:NSColor(srgbRed:0.09,green:0.32,blue:0.51,alpha:1))!.draw(in:box,angle:66)
        let ring = NSBezierPath()
        ring.appendArc(withCenter:NSPoint(x:494,y:530),radius:222,startAngle:8,endAngle:337)
        ring.lineWidth=88; ring.lineCapStyle = .round
        NSColor.white.setStroke(); ring.stroke()
        let tail = NSBezierPath()
        tail.move(to:NSPoint(x:560,y:460)); tail.line(to:NSPoint(x:740,y:280))
        tail.lineWidth=88; tail.lineCapStyle = .round
        mint.setStroke(); tail.stroke()
        mint.setFill()
        NSBezierPath(ovalIn:NSRect(x:416,y:525,width:92,height:92)).fill()
        NSGraphicsContext.current = nil
        let name = "icon_\(size)x\(size)" + (scale == 2 ? "@2x" : "") + ".png"
        try rep.representation(using:.png,properties:[:])!.write(to:target.appendingPathComponent(name))
    }
}
