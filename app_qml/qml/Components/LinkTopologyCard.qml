import QtQuick
import QtQuick.Layouts
import "../theme.js" as T

// 现代精密联机桥接视效卡（纯 GPU 原语，零 Canvas，丝滑巡航动效）
Rectangle {
    id: card
    property bool animating: true
    property string state: "disconnected" // disconnected | connecting | connected | error
    property string leftLabel: "默认游戏端口"
    property string leftSub: "127.0.0.1:25565"
    property string rightLabel: "Steam 房间"
    property string rightSub: "等待创建"

    implicitHeight: 114
    radius: T.RADIUS_LG
    color: T.SURFACE
    border.width: 1
    border.color: state === "connected" ? T.CONNECTED_LINE : T.BORDER
    Behavior on border.color { ColorAnimation { duration: T.DUR_BASE } }

    readonly property color signalColor: {
        if (state === "connected") return T.CONNECTED
        if (state === "connecting") return T.WARN
        if (state === "error") return T.ERROR
        return T.ACCENT
    }

    // 底部 1px 柔和立体线
    Rectangle {
        anchors.left: parent.left; anchors.right: parent.right; anchors.bottom: parent.bottom
        anchors.leftMargin: 16; anchors.rightMargin: 16
        height: 1; color: T.BORDER_STRONG; opacity: 0.4
    }

    RowLayout {
        anchors.fill: parent
        anchors.leftMargin: 24
        anchors.rightMargin: 24
        spacing: 16

        // 左端：本机节点
        ColumnLayout {
            Layout.preferredWidth: 150
            spacing: 4

            Row {
                spacing: 6
                Rectangle { width: 7; height: 7; radius: 3.5; color: T.INK; anchors.verticalCenter: parent.verticalCenter }
                Text { text: "本机端"; font.family: T.FONT_SANS; font.pixelSize: 11; color: T.TEXT_MUTED }
            }

            Text {
                text: card.leftLabel
                font.family: T.FONT_SANS
                font.pixelSize: 15
                font.weight: Font.DemiBold
                color: T.INK
                elide: Text.ElideRight
                Layout.fillWidth: true
            }

            Text {
                text: card.leftSub
                font.family: T.FONT_MONO
                font.pixelSize: 11
                color: T.TEXT_SECONDARY
            }
        }

        // 中央：丝滑信号桥接轨道
        Item {
            Layout.fillWidth: true
            Layout.preferredHeight: 54

            Rectangle {
                id: rail
                anchors.verticalCenter: parent.verticalCenter
                anchors.left: parent.left; anchors.right: parent.right
                height: 2; radius: 1
                color: T.BG_SUBTLE
            }

            Rectangle {
                anchors.verticalCenter: parent.verticalCenter
                anchors.left: parent.left
                width: card.state === "connected" ? parent.width : (card.state === "connecting" ? parent.width * 0.5 : 0)
                height: 2; radius: 1
                color: card.signalColor
                opacity: 0.65
                Behavior on width { NumberAnimation { duration: 400; easing.type: Easing.OutQuint } }
                Behavior on color { ColorAnimation { duration: T.DUR_BASE } }
            }

            // 丝滑巡航胶囊光点
            Rectangle {
                id: shuttle
                width: 24; height: 4; radius: 2
                anchors.verticalCenter: parent.verticalCenter
                color: card.signalColor
                visible: card.state === "connected" || card.state === "connecting"
                x: 0

                SequentialAnimation on x {
                    running: card.animating && shuttle.visible
                    loops: Animation.Infinite
                    NumberAnimation {
                        from: 0
                        to: Math.max(0, rail.width - 24)
                        duration: card.state === "connected" ? 1600 : 1000
                        easing.type: Easing.InOutSine
                    }
                    NumberAnimation {
                        from: Math.max(0, rail.width - 24)
                        to: 0
                        duration: card.state === "connected" ? 1600 : 1000
                        easing.type: Easing.InOutSine
                    }
                }
            }

            Rectangle {
                anchors.centerIn: parent
                width: tagTxt.implicitWidth + 22
                height: 24; radius: 12
                color: card.state === "connected" ? T.CONNECTED_SOFT : T.BG
                border.width: 1
                border.color: card.state === "connected" ? T.CONNECTED_LINE : T.BORDER

                Text {
                    id: tagTxt
                    anchors.centerIn: parent
                    text: {
                        if (card.state === "connected") return "P2P 加密直连中"
                        if (card.state === "connecting") return "正在握手建连…"
                        if (card.state === "error") return "通道已中断"
                        return "加密 P2P 隧道"
                    }
                    font.family: T.FONT_SANS
                    font.pixelSize: 11
                    color: card.state === "connected" ? T.CONNECTED : (card.state === "error" ? T.ERROR : T.TEXT_SECONDARY)
                }
            }
        }

        // 右端：Steam 房间
        ColumnLayout {
            Layout.preferredWidth: 150
            spacing: 4

            Row {
                Layout.alignment: Qt.AlignRight
                spacing: 6
                Text { text: "Steam 房间"; font.family: T.FONT_SANS; font.pixelSize: 11; color: T.TEXT_MUTED }
                Rectangle { width: 7; height: 7; radius: 3.5; color: card.signalColor; anchors.verticalCenter: parent.verticalCenter }
            }

            Text {
                text: card.rightLabel
                font.family: T.FONT_SANS
                font.pixelSize: 15
                font.weight: Font.DemiBold
                color: T.INK
                horizontalAlignment: Text.AlignRight
                elide: Text.ElideRight
                Layout.fillWidth: true
            }

            Text {
                text: card.rightSub
                font.family: T.FONT_MONO
                font.pixelSize: 11
                color: T.TEXT_SECONDARY
                horizontalAlignment: Text.AlignRight
                Layout.fillWidth: true
            }
        }
    }
}
