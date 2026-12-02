import QtQuick
import QtQuick.Layouts
import "../theme.js" as T

// 极简大气顶栏：原创 Stronghold Link 几何桥接徽标 + Steam 身份胶囊 + 丝滑窗口控制
Rectangle {
    id: bar
    height: 56
    color: T.SURFACE

    property var windowRef: null
    property bool animating: true
    property string steamName: "未连接 Steam"
    property string steamAvatar: ""
    property string connectionState: "disconnected" // disconnected | connecting | connected | error
    property bool settingsOpen: false
    property bool isMaximized: false

    signal toggleSettings()
    signal toggleMaximize()

    readonly property color dotColor: {
        if (connectionState === "connected") return T.CONNECTED
        if (connectionState === "connecting") return T.WARN
        if (connectionState === "error") return T.ERROR
        return "#C2C2C7"
    }

    readonly property string stateText: {
        if (connectionState === "connected") return "已联机"
        if (connectionState === "connecting") return "连接中"
        if (connectionState === "error") return "连接异常"
        return "待命"
    }

    Rectangle {
        anchors.left: parent.left; anchors.right: parent.right; anchors.bottom: parent.bottom
        height: 1; color: T.BORDER
    }

    MouseArea {
        anchors.fill: parent
        onPressed: function(mouse) {
            if (windowRef && mouse.button === Qt.LeftButton) windowRef.startSystemMove()
        }
        onDoubleClicked: bar.toggleMaximize()
    }

    RowLayout {
        anchors.fill: parent
        anchors.leftMargin: 22
        anchors.rightMargin: 14
        spacing: 14

        // 原创 Stronghold Link 几何桥接徽标（两座错落堡垒柱 + 水平连接光桥）
        Row {
            spacing: 10
            Layout.alignment: Qt.AlignVCenter

            Item {
                width: 24; height: 20
                anchors.verticalCenter: parent.verticalCenter

                // 左堡垒柱
                Rectangle { x: 0; y: 2; width: 6; height: 16; radius: 2; color: T.INK }
                // 右堡垒柱
                Rectangle { x: 18; y: 2; width: 6; height: 16; radius: 2; color: T.INK }
                // 中央连接桥
                Rectangle { x: 5; y: 8; width: 14; height: 4; radius: 2; color: T.ACCENT }
            }

            Text {
                text: "Stronghold Link"
                font.family: T.FONT_SANS
                font.pixelSize: 14
                font.weight: Font.DemiBold
                color: T.INK
                anchors.verticalCenter: parent.verticalCenter
            }
        }

        // Steam 身份与状态胶囊
        Rectangle {
            Layout.preferredHeight: 32
            Layout.preferredWidth: idRow.implicitWidth + 20
            Layout.leftMargin: 6
            radius: 16
            color: T.BG
            border.width: 1
            border.color: T.BORDER

            Row {
                id: idRow
                anchors.centerIn: parent
                spacing: 8

                Rectangle {
                    width: 22; height: 22; radius: 11
                    color: T.SURFACE_TINT
                    border.width: 1; border.color: T.BORDER
                    clip: true
                    anchors.verticalCenter: parent.verticalCenter

                    Image {
                        anchors.fill: parent
                        source: bar.steamAvatar
                        sourceSize.width: 32; sourceSize.height: 32
                        fillMode: Image.PreserveAspectCrop
                        visible: bar.steamAvatar !== ""
                        smooth: true
                    }
                    Text {
                        anchors.centerIn: parent
                        visible: bar.steamAvatar === ""
                        text: bar.steamName.length > 0 ? bar.steamName.slice(0, 1).toUpperCase() : "S"
                        font.family: T.FONT_SANS; font.pixelSize: 10; color: T.TEXT_SECONDARY
                    }
                }

                Text {
                    text: bar.steamName
                    font.family: T.FONT_SANS; font.pixelSize: 12; font.weight: Font.Medium
                    color: T.INK
                    anchors.verticalCenter: parent.verticalCenter
                }

                Rectangle { width: 1; height: 12; color: T.BORDER; anchors.verticalCenter: parent.verticalCenter }

                // 轻柔呼吸状态圆点
                Item {
                    width: 12; height: 12
                    anchors.verticalCenter: parent.verticalCenter

                    Rectangle {
                        id: ring
                        anchors.centerIn: parent
                        width: 7; height: 7; radius: width / 2
                        color: "transparent"
                        border.width: 1.5; border.color: bar.dotColor
                        visible: bar.animating && (bar.connectionState === "connected" || bar.connectionState === "connecting")

                        SequentialAnimation on width {
                            running: ring.visible; loops: Animation.Infinite
                            NumberAnimation { from: 7; to: 15; duration: 1500; easing.type: Easing.OutCubic }
                            PauseAnimation { duration: 400 }
                        }
                        SequentialAnimation on height {
                            running: ring.visible; loops: Animation.Infinite
                            NumberAnimation { from: 7; to: 15; duration: 1500; easing.type: Easing.OutCubic }
                            PauseAnimation { duration: 400 }
                        }
                        SequentialAnimation on opacity {
                            running: ring.visible; loops: Animation.Infinite
                            NumberAnimation { from: 0.65; to: 0.0; duration: 1500; easing.type: Easing.OutCubic }
                            PauseAnimation { duration: 400 }
                        }
                    }

                    Rectangle {
                        anchors.centerIn: parent
                        width: 7; height: 7; radius: 3.5
                        color: bar.dotColor
                        Behavior on color { ColorAnimation { duration: T.DUR_BASE } }
                    }
                }

                Text {
                    text: bar.stateText
                    font.family: T.FONT_SANS; font.pixelSize: 11
                    color: bar.connectionState === "error" ? T.ERROR : T.TEXT_SECONDARY
                    anchors.verticalCenter: parent.verticalCenter
                }
            }
        }

        Item { Layout.fillWidth: true }

        // 设置按钮
        Rectangle {
            Layout.preferredWidth: 64
            Layout.preferredHeight: 30
            radius: T.RADIUS_SM
            color: bar.settingsOpen ? T.ACCENT_SOFT : (setArea.containsMouse ? T.SURFACE_TINT : "transparent")
            border.width: bar.settingsOpen ? 1 : 0
            border.color: T.ACCENT
            Behavior on color { ColorAnimation { duration: T.DUR_FAST } }

            Text {
                anchors.centerIn: parent
                text: "设置"
                font.family: T.FONT_SANS; font.pixelSize: 12
                color: bar.settingsOpen ? T.ACCENT : T.TEXT_SECONDARY
            }

            MouseArea {
                id: setArea; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor
                onClicked: bar.toggleSettings()
            }
        }

        Rectangle { width: 1; height: 16; color: T.BORDER }

        // 窗口控制（圆润克制）
        Rectangle {
            Layout.preferredWidth: 32; Layout.preferredHeight: 30; radius: T.RADIUS_SM
            color: minArea.containsMouse ? T.SURFACE_TINT : "transparent"
            Behavior on color { ColorAnimation { duration: T.DUR_FAST } }
            Text { anchors.centerIn: parent; text: "—"; font.pixelSize: 11; color: T.TEXT_SECONDARY }
            MouseArea { id: minArea; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor; onClicked: if (windowRef) windowRef.showMinimized() }
        }

        Rectangle {
            Layout.preferredWidth: 32; Layout.preferredHeight: 30; radius: T.RADIUS_SM
            color: maxArea.containsMouse ? T.SURFACE_TINT : "transparent"
            Behavior on color { ColorAnimation { duration: T.DUR_FAST } }
            Text { anchors.centerIn: parent; text: bar.isMaximized ? "❐" : "□"; font.pixelSize: 11; color: T.TEXT_SECONDARY }
            MouseArea { id: maxArea; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor; onClicked: bar.toggleMaximize() }
        }

        Rectangle {
            Layout.preferredWidth: 32; Layout.preferredHeight: 30; radius: T.RADIUS_SM
            color: closeArea.containsMouse ? T.ERROR_SOFT : "transparent"
            Behavior on color { ColorAnimation { duration: T.DUR_FAST } }
            Text { anchors.centerIn: parent; text: "✕"; font.pixelSize: 11; color: closeArea.containsMouse ? T.ERROR : T.TEXT_SECONDARY }
            MouseArea { id: closeArea; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor; onClicked: if (windowRef) windowRef.close() }
        }
    }
}
