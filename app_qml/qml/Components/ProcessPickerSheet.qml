import QtQuick
import QtQuick.Layouts
import "../theme.js" as T

// 对称缩放淡入淡出弹窗（0.95 -> 1.0 -> 0.95，退出动画完毕后再释放内存）
Item {
    id: sheet
    property bool open: false
    property bool loading: false
    property var processes: []
    property int selectedPort: 25565
    property string filterText: ""

    signal closeRequested()
    signal exited()
    signal refreshRequested()
    signal processSelected(var proc)

    property bool shown: false
    Component.onCompleted: shown = open
    onOpenChanged: {
        shown = open
        if (!open) exitTimer.restart()
        else exitTimer.stop()
    }

    Timer {
        id: exitTimer
        interval: T.DUR_BASE + 20
        onTriggered: if (!sheet.open) sheet.exited()
    }

    readonly property var filteredProcesses: {
        var list = sheet.processes || []
        var q = sheet.filterText.trim().toLowerCase()
        if (!q) return list
        var out = []
        for (var i = 0; i < list.length; i++) {
            var p = list[i]
            var hay = (String(p.displayName || "") + " " + String(p.process || "") + " " + String(p.port || "")).toLowerCase()
            if (hay.indexOf(q) >= 0) out.push(p)
        }
        return out
    }

    Rectangle {
        anchors.fill: parent
        color: "#380F172A"
        opacity: sheet.shown ? 1.0 : 0.0
        Behavior on opacity { NumberAnimation { duration: T.DUR_BASE; easing.type: Easing.OutCubic } }
        MouseArea { anchors.fill: parent; onClicked: sheet.closeRequested() }
    }

    Rectangle {
        anchors.centerIn: parent
        width: Math.min(parent.width - 48, 490)
        height: Math.min(parent.height - 64, 450)
        radius: T.RADIUS_LG
        color: T.SURFACE
        border.width: 1
        border.color: T.BORDER
        opacity: sheet.shown ? 1.0 : 0.0
        scale: sheet.shown ? 1.0 : 0.95

        Behavior on opacity { NumberAnimation { duration: T.DUR_FAST; easing.type: Easing.OutCubic } }
        Behavior on scale {
            NumberAnimation {
                duration: T.DUR_BASE
                easing.type: Easing.BezierSpline
                easing.bezierCurve: T.EASE_OUT
            }
        }

        MouseArea { anchors.fill: parent }

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: 22
            spacing: 14

            RowLayout {
                Layout.fillWidth: true
                ColumnLayout {
                    spacing: 2
                    Text { text: "切换转发进程"; font.family: T.FONT_SANS; font.pixelSize: 16; font.weight: Font.DemiBold; color: T.INK }
                    Text { text: "点击任意正在监听端口的本机进程"; font.family: T.FONT_SANS; font.pixelSize: 12; color: T.TEXT_MUTED }
                }
                Item { Layout.fillWidth: true }
                TactileButton {
                    text: sheet.loading ? "扫描中" : "刷新"
                    variant: "secondary"; fontSize: 12; disabled: sheet.loading
                    Layout.preferredWidth: 64; Layout.preferredHeight: 30
                    onClicked: sheet.refreshRequested()
                }
            }

            Rectangle {
                Layout.fillWidth: true; Layout.preferredHeight: 38; radius: T.RADIUS_SM
                color: T.BG; border.width: 1; border.color: searchInput.activeFocus ? T.ACCENT : T.BORDER
                TextInput {
                    id: searchInput
                    anchors.fill: parent; anchors.leftMargin: 12; anchors.rightMargin: 12
                    verticalAlignment: Text.AlignVCenter; font.family: T.FONT_SANS; font.pixelSize: 13; color: T.INK; clip: true
                    onTextChanged: sheet.filterText = text
                    Text { anchors.fill: parent; verticalAlignment: Text.AlignVCenter; text: "搜索进程名或端口号…"; font.family: T.FONT_SANS; font.pixelSize: 13; color: T.TEXT_MUTED; visible: searchInput.text === "" }
                }
            }

            Rectangle {
                Layout.fillWidth: true; Layout.fillHeight: true; radius: T.RADIUS_MD
                color: T.BG; border.width: 1; border.color: T.BORDER; clip: true

                ListView {
                    anchors.fill: parent; anchors.margins: 6; spacing: 6; clip: true; cacheBuffer: 120
                    model: sheet.filteredProcesses

                    delegate: Rectangle {
                        required property var modelData
                        width: ListView.view.width; height: 52; radius: T.RADIUS_SM
                        property bool isSelected: Number(modelData.port) === sheet.selectedPort
                        color: isSelected ? T.ACCENT_SOFT : (rArea.containsMouse ? T.SURFACE : T.SURFACE_HOVER)
                        border.width: 1; border.color: isSelected ? T.ACCENT : T.BORDER
                        scale: rArea.pressed ? 0.985 : 1.0
                        Behavior on scale { NumberAnimation { duration: 90; easing.type: Easing.OutCubic } }

                        RowLayout {
                            anchors.fill: parent; anchors.leftMargin: 12; anchors.rightMargin: 12; spacing: 10
                            ColumnLayout {
                                Layout.fillWidth: true; spacing: 2
                                Text { text: modelData.displayName || modelData.process; font.family: T.FONT_SANS; font.pixelSize: 13; font.weight: Font.Medium; color: T.INK }
                                Text { text: (modelData.process || "") + " · PID " + modelData.pid; font.family: T.FONT_MONO; font.pixelSize: 11; color: T.TEXT_MUTED }
                            }
                            Text {
                                text: ":" + modelData.port + " " + String(modelData.protocol || "tcp").toUpperCase()
                                font.family: T.FONT_MONO; font.pixelSize: 12; font.weight: Font.DemiBold
                                color: isSelected ? T.ACCENT : T.INK
                            }
                        }

                        MouseArea { id: rArea; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor; onClicked: sheet.processSelected(modelData) }
                    }
                }
            }

            RowLayout {
                Layout.fillWidth: true
                Item { Layout.fillWidth: true }
                TactileButton { text: "关闭"; variant: "ghost"; fontSize: 13; Layout.preferredWidth: 64; Layout.preferredHeight: 32; onClicked: sheet.closeRequested() }
            }
        }
    }
}
