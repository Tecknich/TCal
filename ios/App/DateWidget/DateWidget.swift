import SwiftUI
import WidgetKit

// A Home Screen and Lock Screen widget with today's weekday and date. iOS only
// lets Apple's own Calendar redraw its app icon each day, so this is how
// TCalendar shows the date. It needs no data from the app: the timeline is
// simply the next week of midnights, and iOS swaps the entry at each one.

struct DayEntry: TimelineEntry {
    let date: Date
}

struct DayProvider: TimelineProvider {
    func placeholder(in context: Context) -> DayEntry { DayEntry(date: .now) }

    func getSnapshot(in context: Context, completion: @escaping (DayEntry) -> Void) {
        completion(DayEntry(date: .now))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<DayEntry>) -> Void) {
        let calendar = Calendar.current
        let today = calendar.startOfDay(for: .now)
        let days = (0..<8).compactMap { calendar.date(byAdding: .day, value: $0, to: today) }
        completion(Timeline(entries: days.map(DayEntry.init), policy: .atEnd))
    }
}

private let brand = Color(light: Color(red: 0.10, green: 0.45, blue: 0.91), dark: Color(red: 0.37, green: 0.61, blue: 1.0))

private extension Color {
    init(light: Color, dark: Color) {
        self.init(UIColor { $0.userInterfaceStyle == .dark ? UIColor(dark) : UIColor(light) })
    }
}

struct DayView: View {
    @Environment(\.widgetFamily) private var family
    let entry: DayEntry

    private var weekday: String { entry.date.formatted(.dateTime.weekday(.wide)) }
    private var shortWeekday: String { entry.date.formatted(.dateTime.weekday(.abbreviated)).uppercased() }
    private var day: String { entry.date.formatted(.dateTime.day()) }
    private var month: String { entry.date.formatted(.dateTime.month(.wide)) }

    var body: some View {
        switch family {
        case .accessoryCircular:
            VStack(spacing: -2) {
                Text(shortWeekday).font(.system(size: 11, weight: .semibold))
                Text(day).font(.system(size: 26, weight: .semibold, design: .rounded))
            }
            .widgetAccentable()
            .containerBackground(for: .widget) { AccessoryWidgetBackground() }
        case .accessoryRectangular:
            VStack(alignment: .leading, spacing: 0) {
                Text(weekday).font(.headline).widgetAccentable()
                Text("\(month) \(day)").font(.body)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .containerBackground(for: .widget) { Color.clear }
        case .accessoryInline:
            Text(entry.date.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day()))
                .containerBackground(for: .widget) { Color.clear }
        default:
            VStack(alignment: .leading, spacing: 0) {
                Text(weekday.uppercased())
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(brand)
                    .widgetAccentable()
                Text(day)
                    .font(.system(size: 64, weight: .light, design: .rounded))
                    .minimumScaleFactor(0.6)
                    .lineLimit(1)
                Spacer(minLength: 0)
                Text(month)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .containerBackground(for: .widget) { Color(uiColor: .systemBackground) }
        }
    }
}

struct DateWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "TodayDate", provider: DayProvider()) { entry in
            DayView(entry: entry)
        }
        .configurationDisplayName("Today")
        .description("Today's weekday and date.")
        .supportedFamilies([.systemSmall, .accessoryCircular, .accessoryRectangular, .accessoryInline])
    }
}

@main
struct TCalWidgets: WidgetBundle {
    var body: some Widget {
        DateWidget()
    }
}
