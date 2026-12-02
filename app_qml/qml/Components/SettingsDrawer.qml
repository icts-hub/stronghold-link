import QtQuick
import QtQuick.Layouts
import "../theme.js" as T

// apple-design 空间一致性抽屉：对称右进右出（iOS 抽屉贝塞尔曲线），退出动画完成后通知 Loader 卸载释内存
Item {
    id: drawer
    property bool open: false
    property int gamePort: 25565
    property string gameProto: "tcp"
    property var relayNodes: []
    property bool discoveringRelays: false
    property var diagnostics: ({})

    signal closeRequested()
    signal exited()
    signal saveSettings(var settings)
    signal discoverRelaysRequested()

    property bool shown: false
    Component.onCompleted: shown = open
    onOpenChanged: {
        shown = open
        if (!open) exitTimer.restart()
        else exitTimer.stop()
    }

    Timer {
        id: exitTimer
        interval: T.DUR_DRAWER + 20
        onTriggered: if (!drawer.open) drawer.exited()
    }

    Rectangle {
        anchors.fill: parent
        color: "#380F172A"
        opacity: drawer.shown ? 1.0 : 0.0
        Behavior on opacity { NumberAnimation { duration: T.DUR_BASE; easing.type: Easing.OutCubic } }
        MouseArea { anchors.fill: parent; onClicked: drawer.closeRequested() }
    }

    Rectangle {
        anchors.top: parent.top
        anchors.bottom: parent.bottom
        width: Math.min(parent.width - 40, 390)
        x: drawer.shown ? parent.width - width : parent.width
        color: T.SURFACE

        Behavior on x {
            NumberAnimation {
                duration: T.DUR_DRAWER
                easing.type: Easing.BezierSpline
                easing.bezierCurve: T.EASE_DRAWER
            }
        }

        MouseArea { anchors.fill: parent }
        Rectangle { anchors.top: parent.top; anchors.bottom: parent.bottom; anchors.left: parent.left; width: 1; color: T.BORDER }

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: 24
            spacing: 16

            RowLayout {
                Layout.fillWidth: true
                Text { text: "设置与诊断"; font.family: T.FONT_SANS; font.pixelSize: 16; font.weight: Font.DemiBold; color: T.INK }
                Item { Layout.fillWidth: true }
                TactileButton { text: "关闭"; variant: "ghost"; fontSize: 13; Layout.preferredWidth: 54; Layout.preferredHeight: 30; onClicked: drawer.closeRequested() }
            }

            Rectangle { Layout.fillWidth: true; height: 1; color: T.BORDER }

            ColumnLayout {
                Layout.fillWidth: true; spacing: 6
                Text { text: "手动指定游戏端口"; font.family: T.FONT_SANS; font.pixelSize: 13; color: T.TEXT_SECONDARY }
                Rectangle {
                    Layout.fillWidth: true; Layout.preferredHeight: 38; radius: T.RADIUS_SM; color: T.BG; border.width: 1
                    border.color: portInput.activeFocus ? T.ACCENT : T.BORDER
                    Behavior on border.color { ColorAnimation { duration: T.DUR_FAST } }
                    TextInput {
                        id: portInput
                        anchors.fill: parent; anchors.leftMargin: 12; anchors.rightMargin: 12
                        verticalAlignment: Text.AlignVCenter; text: String(drawer.gamePort)
                        font.family: T.FONT_MONO; font.pixelSize: 13; color: T.INK
                        validator: IntValidator { bottom: 1; top: 65535 }
                    }
                }
            }

            ColumnLayout {
                Layout.fillWidth: true; spacing: 6
                RowLayout {
                    Layout.fillWidth: true; spacing: 8
                    Text { text: "国内中转节点（可填自建 VPS）"; font.family: T.FONT_SANS; font.pixelSize: 13; color: T.TEXT_SECONDARY }
                    Item { Layout.fillWidth: true }
                    TactileButton {
                        text: drawer.discoveringRelays ? "测速中…" : "自动优选"
                        variant: "secondary"; fontSize: 11
                        enabled: !drawer.discoveringRelays
                        Layout.preferredWidth: 72; Layout.preferredHeight: 26
                        onClicked: drawer.discoverRelaysRequested()
                    }
                }
                Rectangle {
                    Layout.fillWidth: true; Layout.preferredHeight: 68; radius: T.RADIUS_SM; color: T.BG; border.width: 1
                    border.color: relayInput.activeFocus ? T.ACCENT : T.BORDER
                    Behavior on border.color { ColorAnimation { duration: T.DUR_FAST } }
                    clip: true
                    TextEdit {
                        id: relayInput
                        anchors.fill: parent; anchors.margins: 10
                        text: Array.isArray(drawer.relayNodes) ? drawer.relayNodes.join("\n") : ""
                        font.family: T.FONT_MONO; font.pixelSize: 11; color: T.INK
                        wrapMode: TextEdit.WrapAnywhere
                        Text {
                            anchors.fill: parent
                            text: "留空自动优选国内可用节点\n示例: tcp://你的服务器IP:11010"
                            font.family: T.FONT_SANS; font.pixelSize: 11; color: T.TEXT_MUTED
                            visible: relayInput.text.trim() === ""
                        }
                    }
                }
            }

            TactileButton {
                Layout.fillWidth: true; Layout.preferredHeight: 40
                text: "保存设置"; variant: "accent"; fontSize: 13
                onClicked: {
                    drawer.saveSettings({
                        gamePort: Number(portInput.text) || 25565,
                        gameProto: drawer.gameProto,
                        relayNodes: relayInput.text.trim()
                    })
                    drawer.closeRequested()
                }
            }

            Rectangle { Layout.fillWidth: true; height: 1; color: T.BORDER }

            ColumnLayout {
                Layout.fillWidth: true; spacing: 4
                Text { text: "传输层信息"; font.family: T.FONT_SANS; font.pixelSize: 13; font.weight: Font.Medium; color: T.TEXT_SECONDARY }
                Text { text: "引擎: " + (drawer.diagnostics.engine || "easytier") + "  ·  状态: " + (drawer.diagnostics.dataplaneState || "idle"); font.family: T.FONT_MONO; font.pixelSize: 12; color: T.INK }
                Text { text: "虚拟地址: " + (drawer.diagnostics.virtualIp || "未分配"); font.family: T.FONT_MONO; font.pixelSize: 12; color: T.TEXT_MUTED }
            }

            Rectangle {
                Layout.fillWidth: true; Layout.fillHeight: true; radius: T.RADIUS_SM
                color: T.BG; border.width: 1; border.color: T.BORDER; clip: true

                ListView {
                    anchors.fill: parent; anchors.margins: 10; cacheBuffer: 100
                    model: drawer.diagnostics.logs || []
                    clip: true
                    delegate: Text {
                        required property string modelData
                        width: ListView.view.width; text: modelData
                        font.family: T.FONT_MONO; font.pixelSize: 11; color: T.TEXT_SECONDARY; wrapMode: Text.WrapAnywhere
                    }
                }
            }
        }
    }
}
