import Foundation

/// 无 GUI、无权限请求、无模拟系统按键。直接注入修饰键按下、松开和活动计数。
@main enum OptionGestureTests {
    static func main() {
        var detector = OptionGesture()
        typealias Side = OptionGesture.Side
        func edge(_ side: Side?, _ down: Bool, _ time: TimeInterval, _ activity: UInt32 = 0) -> Bool {
            detector.update(side: side, down: down, at: time, activity: activity)
        }
        func tap(_ time: TimeInterval, _ side: Side = .left, _ activity: UInt32 = 0) -> Bool {
            precondition(!edge(side, true, time, activity))
            return edge(side, false, time + 0.05, activity)
        }

        precondition(!tap(0) && tap(0.15))
        precondition(!tap(0.20) && tap(0.30, .right))
        precondition(!tap(1, .right) && tap(1.35, .right))
        precondition(!tap(2) && !tap(2.351) && tap(2.5))
        precondition(!tap(3) && !edge(.left, true, 3.1) && !edge(.left, false, 3.55))
        precondition(!tap(3.6))

        // 普通按键 / 鼠标点击插入两次敲击之间，或与 Option 组成快捷键，都不触发。
        precondition(!tap(4, .left, 1) && !tap(4.1, .left, 2))
        precondition(!edge(.left, true, 4.2, 2) && !edge(.left, false, 4.25, 3))
        precondition(!tap(4.3, .right, 3))
        precondition(!tap(5) && !edge(nil, false, 5.1) && !tap(5.2))
        precondition(!edge(nil, true, 5.3) && !edge(.left, false, 5.4) && !tap(5.45))

        // 两侧同时按住，不得把最后一个键的释放误判为一次敲击。
        precondition(!tap(6) && !edge(.left, true, 6.1) && !edge(.right, true, 6.12))
        precondition(!edge(.left, true, 6.13) && !edge(.right, false, 6.14) && !tap(6.2))
        detector.reset() // 切换应用
        precondition(!tap(6.3))
        precondition(!edge(.left, false, 6.4) && !tap(6.45))
        precondition(!edge(.right, true, 6.6) && !edge(.left, false, 6.61))
        precondition(!tap(6.7))
        print("PASS: Double Option — left/right, 350 ms, chords, app switch and overlapping modifiers")
    }
}
