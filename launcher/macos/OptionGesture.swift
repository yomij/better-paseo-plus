import Foundation

/// 仅接收修饰键边沿和活动计数：不订阅普通键事件，也不持有用户输入。
/// 与看板快捷键保持一致，按下再松开才算一次。两次可使用不同侧的 Option。
struct OptionGesture {
    static let interval: TimeInterval = 0.350
    enum Side { case left, right }

    private var press: (side: Side, time: TimeInterval, activity: UInt32)?
    private var previous: (time: TimeInterval, activity: UInt32)?
    private var waitingForRelease = false

    mutating func reset() {
        self = Self()
    }

    /// side == nil 表示其他修饰键变化或带有修饰组合。按住左右两个 Option 时，
    /// 系统在释放第一个键后仍报告 Option 为按下，因此必须等待全部松开再接受新手势。
    mutating func update(side: Side?, down: Bool, at time: TimeInterval, activity: UInt32) -> Bool {
        guard !waitingForRelease, let side else {
            reset()
            waitingForRelease = down
            return false
        }
        if down {
            guard press == nil else {
                reset()
                waitingForRelease = true
                return false
            }
            press = (side, time, activity)
            return false
        }

        guard let start = press, side == start.side, start.activity == activity,
              time >= start.time, time <= (start.time + Self.interval).nextUp else {
            reset()
            return false
        }
        press = nil
        if let last = previous, last.activity == activity,
           start.time >= last.time, time <= (last.time + Self.interval).nextUp {
            reset()
            return true
        }
        previous = (time, activity)
        return false
    }
}
