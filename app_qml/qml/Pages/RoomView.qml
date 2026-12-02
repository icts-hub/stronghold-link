import QtQuick
import QtQuick.Layouts
import "../Components"
import "../theme.js" as T

// 全分辨率自适应双栏联机页：铺满视口 + 修复成员行左对齐 + 清晰可见的开关滑块
Item {
    id: view
    property bool animating: true
    property string lobbyId: ""
    property bool isOwner: false
    property string connectionState: "connected"
    property var members: []
    property bool tunnelEnabled: false
    property string localAddress: "127.0.0.1:25565"
    property int gamePort: 25565
    property string targetProcess: ""
    property var friendsList: []
    property bool copied: false
    property bool copiedLobby: false
    property var invitedMap: ({})

    signal inviteOverlay()
    signal inviteFriend(string steamId)
    signal refreshFriends()
    signal toggleTunnel(bool enabled)
    signal pickProcess()
    signal leaveRoom()
    signal copyAddress(string addr)

    readonly property real s: Math.max(1.0, Math.min(1.22, Math.min(width / 1280.0, height / 760.0)))
    readonly property int padX: Math.round(Math.max(24, Math.min(56, width * 0.032)))
    readonly property int padY: Math.round(Math.max(20, Math.min(44, height * 0.035)))

    Timer { id: copyResetTimer; interval: 1800; onTriggered: view.copied = false }
    Timer { id: copyLobbyTimer; interval: 1800; onTriggered: view.copiedLobby = false }

    RowLayout {
        anchors.fill: parent
        anchors.leftMargin: view.padX
        anchors.rightMargin: view.padX
        anchors.topMargin: view.padY
        anchors.bottomMargin: view.padY
        spacing: Math.round(24 * view.s)

        // ══ 左栏（58%）：房间头 + 链路视效 + 端口转发控制 + 成员列表 ══
        ColumnLayout {
            Layout.fillWidth: true
            Layout.fillHeight: true
            Layout.preferredWidth: 58
            spacing: Math.round(16 * view.s)

            RowLayout {
                Layout.fillWidth: true
                spacing: 12

                Text {
                    text: view.isOwner ? "我的联机房间" : "已加入联机房间"
                    font.family: T.FONT_SANS
                    font.pixelSize: Math.round(22 * view.s)
                    font.weight: Font.DemiBold
                    color: T.INK
                }

                Rectangle {
                    visible: view.lobbyId !== ""
                    Layout.preferredWidth: lCopyTxt.implicitWidth + 20
                    Layout.preferredHeight: Math.round(28 * view.s)
                    radius: Math.round(14 * view.s)
                    color: view.copiedLobby ? T.ACCENT_SOFT : T.SURFACE
                    border.width: 1
                    border.color: view.copiedLobby ? T.ACCENT : T.BORDER

                    Text {
                        id: lCopyTxt
                        anchors.centerIn: parent
                        text: view.copiedLobby ? "✓ 房间号已复制" : ("房间 " + view.lobbyId)
                        font.family: T.FONT_MONO
                        font.pixelSize: Math.round(12 * view.s)
                        color: view.copiedLobby ? T.ACCENT : T.TEXT_SECONDARY
                    }

                    MouseArea {
                        anchors.fill: parent; cursorShape: Qt.PointingHandCursor
                        onClicked: {
                            view.copyAddress(view.lobbyId)
                            view.copiedLobby = true
                            copyLobbyTimer.restart()
                        }
                    }
                }

                Item { Layout.fillWidth: true }

                Text {
                    text: "退出房间"
                    font.family: T.FONT_SANS
                    font.pixelSize: Math.round(13 * view.s)
                    color: leaveArea.containsMouse ? T.ERROR : T.TEXT_SECONDARY
                    Behavior on color { ColorAnimation { duration: T.DUR_FAST } }
                    MouseArea {
                        id: leaveArea; anchors.fill: parent; anchors.margins: -8; hoverEnabled: true; cursorShape: Qt.PointingHandCursor
                        onClicked: view.leaveRoom()
                    }
                }
            }

            LinkTopologyCard {
                Layout.fillWidth: true
                Layout.preferredHeight: Math.round(118 * view.s)
                animating: view.animating
                state: view.tunnelEnabled ? view.connectionState : "disconnected"
                leftLabel: view.targetProcess !== "" ? view.targetProcess : (view.isOwner ? "本机游戏服务" : "本地入口")
                leftSub: view.localAddress
                rightLabel: "房内成员 (" + (view.members ? view.members.length : 0) + ")"
                rightSub: view.tunnelEnabled ? "转发运行中" : "转发已暂停"
            }

            // 端口转发与进程切换主控卡
            Rectangle {
                Layout.fillWidth: true
                Layout.preferredHeight: Math.round(90 * view.s)
                radius: T.RADIUS_LG
                color: T.SURFACE
                border.width: 1
                border.color: view.tunnelEnabled ? T.CONNECTED_LINE : T.BORDER
                Behavior on border.color { ColorAnimation { duration: T.DUR_BASE } }

                RowLayout {
                    anchors.fill: parent
                    anchors.leftMargin: Math.round(22 * view.s)
                    anchors.rightMargin: Math.round(22 * view.s)
                    spacing: 12

                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 6

                        Row {
                            Layout.fillWidth: true
                            spacing: 8
                            Text {
                                text: view.isOwner
                                    ? (view.targetProcess !== "" ? "共享进程 · " + view.targetProcess : "共享本机游戏端口")
                                    : "游戏本地连接地址"
                                font.family: T.FONT_SANS
                                font.pixelSize: Math.round(13 * view.s)
                                font.weight: Font.Medium
                                color: T.TEXT_SECONDARY
                                anchors.verticalCenter: parent.verticalCenter
                            }

                            Rectangle {
                                visible: view.isOwner
                                width: swLbl.implicitWidth + 16
                                height: Math.round(24 * view.s)
                                radius: 5
                                color: swArea.containsMouse ? T.SURFACE_TINT : T.BG
                                border.width: 1
                                border.color: T.BORDER
                                anchors.verticalCenter: parent.verticalCenter

                                Text { id: swLbl; anchors.centerIn: parent; text: "切换进程"; font.family: T.FONT_SANS; font.pixelSize: Math.round(11 * view.s); color: T.ACCENT }
                                MouseArea { id: swArea; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor; onClicked: view.pickProcess() }
                            }
                        }

                        Row {
                            Layout.fillWidth: true
                            spacing: 10
                            Text {
                                text: view.localAddress
                                font.family: T.FONT_MONO
                                font.pixelSize: Math.round(18 * view.s)
                                font.weight: Font.DemiBold
                                color: T.INK
                                anchors.verticalCenter: parent.verticalCenter
                            }

                            Rectangle {
                                width: cLbl.implicitWidth + 18
                                height: Math.round(26 * view.s)
                                radius: 6
                                color: view.copied ? T.ACCENT_SOFT : (cArea.containsMouse ? T.SURFACE_TINT : T.BG)
                                border.width: 1
                                border.color: view.copied ? T.ACCENT : T.BORDER
                                scale: cArea.pressed ? 0.95 : 1.0
                                Behavior on color { ColorAnimation { duration: 120 } }
                                Behavior on scale { NumberAnimation { duration: 90 } }

                                Text { id: cLbl; anchors.centerIn: parent; text: view.copied ? "✓ 已复制" : "复制地址"; font.family: T.FONT_SANS; font.pixelSize: Math.round(12 * view.s); color: view.copied ? T.ACCENT : T.TEXT_SECONDARY }
                                MouseArea {
                                    id: cArea; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor
                                    onClicked: { view.copyAddress(view.localAddress); view.copied = true; copyResetTimer.restart() }
                                }
                            }
                        }
                    }

                    // 清晰可靠的滑动开关（确保白色滑块始终置顶可见）
                    Rectangle {
                        id: switchTrack
                        Layout.preferredWidth: Math.round(52 * view.s)
                        Layout.preferredHeight: Math.round(28 * view.s)
                        radius: height / 2
                        color: view.tunnelEnabled ? T.ACCENT : "#CBD5E1"
                        Behavior on color { ColorAnimation { duration: T.DUR_FAST; easing.type: Easing.OutCubic } }

                        Rectangle {
                            z: 2
                            width: switchTrack.height - 6
                            height: switchTrack.height - 6
                            radius: width / 2
                            y: 3
                            x: view.tunnelEnabled ? (switchTrack.width - width - 3) : 3
                            color: "#FFFFFF"
                            border.width: 0.5
                            border.color: "#22000000"

                            Behavior on x {
                                NumberAnimation {
                                    duration: 180
                                    easing.type: Easing.BezierSpline
                                    easing.bezierCurve: T.EASE_OUT
                                }
                            }
                        }

                        MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: view.toggleTunnel(!view.tunnelEnabled) }
                    }
                }
            }

            // 房内成员卡片
            Rectangle {
                Layout.fillWidth: true
                Layout.fillHeight: true
                radius: T.RADIUS_LG
                color: T.SURFACE
                border.width: 1
                border.color: T.BORDER
                clip: true

                ColumnLayout {
                    anchors.fill: parent
                    anchors.margins: Math.round(20 * view.s)
                    spacing: 12

                    Text {
                        Layout.fillWidth: true
                        horizontalAlignment: Text.AlignLeft
                        text: "房内成员 (" + (view.members ? view.members.length : 0) + ")"
                        font.family: T.FONT_SANS
                        font.pixelSize: Math.round(15 * view.s)
                        font.weight: Font.DemiBold
                        color: T.INK
                    }

                    ListView {
                        Layout.fillWidth: true
                        Layout.fillHeight: true
                        spacing: 8
                        clip: true
                        cacheBuffer: 120
                        model: view.members || []

                        delegate: Rectangle {
                            id: mRow
                            required property var modelData
                            width: ListView.view.width
                            height: Math.round(58 * view.s)
                            radius: T.RADIUS_MD
                            color: T.BG
                            border.width: 1
                            border.color: T.BORDER

                            RowLayout {
                                anchors.fill: parent
                                anchors.leftMargin: 16
                                anchors.rightMargin: 16
                                spacing: 14

                                Rectangle {
                                    Layout.preferredWidth: Math.round(36 * view.s)
                                    Layout.preferredHeight: Math.round(36 * view.s)
                                    radius: Math.round(18 * view.s)
                                    color: T.SURFACE_TINT
                                    border.width: 1
                                    border.color: T.BORDER
                                    clip: true

                                    Image {
                                        anchors.fill: parent
                                        source: modelData.avatar || ""
                                        sourceSize.width: 40; sourceSize.height: 40
                                        fillMode: Image.PreserveAspectCrop
                                        visible: (modelData.avatar || "") !== ""
                                        smooth: true
                                    }
                                    Text {
                                        anchors.centerIn: parent
                                        visible: (modelData.avatar || "") === ""
                                        text: (modelData.name || "?").slice(0, 1).toUpperCase()
                                        font.family: T.FONT_SANS; font.pixelSize: 13; color: T.TEXT_SECONDARY
                                    }
                                }

                                // 明确左对齐，彻底修复成员信息偏中问题
                                ColumnLayout {
                                    Layout.fillWidth: true
                                    Layout.alignment: Qt.AlignVCenter | Qt.AlignLeft
                                    spacing: 2

                                    Row {
                                        Layout.fillWidth: true
                                        Layout.alignment: Qt.AlignLeft
                                        spacing: 8

                                        Text {
                                            text: modelData.name || modelData.steamId
                                            font.family: T.FONT_SANS
                                            font.pixelSize: Math.round(14 * view.s)
                                            font.weight: Font.Medium
                                            color: T.INK
                                            anchors.verticalCenter: parent.verticalCenter
                                        }

                                        Rectangle {
                                            visible: Boolean(modelData.owner)
                                            width: 38; height: 19; radius: 4
                                            color: T.SURFACE_TINT
                                            anchors.verticalCenter: parent.verticalCenter
                                            Text { anchors.centerIn: parent; text: "房主"; font.family: T.FONT_SANS; font.pixelSize: 11; color: T.TEXT_SECONDARY }
                                        }
                                    }

                                    Text {
                                        Layout.fillWidth: true
                                        Layout.alignment: Qt.AlignLeft
                                        horizontalAlignment: Text.AlignLeft
                                        text: modelData.self
                                            ? "当前设备"
                                            : (modelData.linkType === "direct" ? "P2P 直连" : (modelData.linkType === "relay" ? "国内中转" : "加密隧道"))
                                        font.family: T.FONT_SANS
                                        font.pixelSize: Math.round(12 * view.s)
                                        color: T.TEXT_MUTED
                                    }
                                }

                                Rectangle {
                                    Layout.preferredWidth: latLbl.implicitWidth + 18
                                    Layout.preferredHeight: Math.round(26 * view.s)
                                    radius: 6
                                    color: modelData.self ? T.SURFACE : (modelData.latencyMs !== null && modelData.latencyMs !== undefined ? T.CONNECTED_SOFT : T.SURFACE)
                                    border.width: 1
                                    border.color: modelData.self ? T.BORDER : (modelData.latencyMs !== null && modelData.latencyMs !== undefined ? T.CONNECTED_LINE : T.BORDER)

                                    Text {
                                        id: latLbl
                                        anchors.centerIn: parent
                                        text: modelData.self ? "本机" : (modelData.latencyMs !== null && modelData.latencyMs !== undefined ? modelData.latencyMs + " ms" : "连接中")
                                        font.family: T.FONT_MONO
                                        font.pixelSize: Math.round(12 * view.s)
                                        color: modelData.self ? T.TEXT_MUTED : (modelData.latencyMs !== null && modelData.latencyMs !== undefined ? (modelData.latencyMs > 120 ? T.WARN : T.CONNECTED) : T.TEXT_MUTED)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // ══ 右栏（42%）：Steam 好友邀请面板 ══
        Rectangle {
            Layout.fillWidth: true
            Layout.fillHeight: true
            Layout.preferredWidth: 42
            radius: T.RADIUS_LG
            color: T.SURFACE
            border.width: 1
            border.color: T.BORDER

            ColumnLayout {
                anchors.fill: parent
                anchors.margins: Math.round(22 * view.s)
                spacing: Math.round(14 * view.s)

                RowLayout {
                    Layout.fillWidth: true
                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 2
                        Text {
                            Layout.fillWidth: true; horizontalAlignment: Text.AlignLeft
                            text: "邀请 Steam 好友"
                            font.family: T.FONT_SANS; font.pixelSize: Math.round(16 * view.s); font.weight: Font.DemiBold; color: T.INK
                        }
                        Text {
                            Layout.fillWidth: true; horizontalAlignment: Text.AlignLeft
                            text: "好友点「加入游戏」自动连入房间"
                            font.family: T.FONT_SANS; font.pixelSize: Math.round(12 * view.s); color: T.TEXT_MUTED
                        }
                    }
                    TactileButton {
                        text: "刷新"; variant: "secondary"; fontSize: Math.round(12 * view.s)
                        Layout.preferredWidth: Math.round(58 * view.s); Layout.preferredHeight: Math.round(30 * view.s)
                        onClicked: view.refreshFriends()
                    }
                }

                TactileButton {
                    Layout.fillWidth: true
                    Layout.preferredHeight: Math.round(44 * view.s)
                    text: "打开 Steam 邀请弹窗"
                    variant: "accent"
                    fontSize: Math.round(14 * view.s)
                    onClicked: view.inviteOverlay()
                }

                Rectangle {
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    radius: T.RADIUS_MD
                    color: T.BG
                    border.width: 1
                    border.color: T.BORDER
                    clip: true

                    ListView {
                        anchors.fill: parent
                        anchors.margins: 8
                        spacing: 6
                        clip: true
                        cacheBuffer: 120
                        model: view.friendsList || []

                        delegate: Rectangle {
                            required property var modelData
                            width: ListView.view.width
                            height: Math.round(52 * view.s)
                            radius: T.RADIUS_SM
                            color: T.SURFACE
                            border.width: 1
                            border.color: T.BORDER

                            RowLayout {
                                anchors.fill: parent
                                anchors.leftMargin: 12
                                anchors.rightMargin: 12
                                spacing: 12

                                Rectangle {
                                    Layout.preferredWidth: Math.round(32 * view.s)
                                    Layout.preferredHeight: Math.round(32 * view.s)
                                    radius: Math.round(16 * view.s)
                                    color: T.SURFACE_TINT; border.width: 1; border.color: T.BORDER; clip: true
                                    Image { anchors.fill: parent; source: modelData.avatar || ""; sourceSize.width: 36; sourceSize.height: 36; fillMode: Image.PreserveAspectCrop; visible: (modelData.avatar || "") !== ""; smooth: true }
                                    Text { anchors.centerIn: parent; visible: (modelData.avatar || "") === ""; text: String(modelData.name || "?").slice(0, 1).toUpperCase(); font.family: T.FONT_SANS; font.pixelSize: 12; color: T.TEXT_SECONDARY }
                                }

                                ColumnLayout {
                                    Layout.fillWidth: true
                                    Layout.alignment: Qt.AlignVCenter | Qt.AlignLeft
                                    spacing: 2
                                    Text {
                                        Layout.fillWidth: true; horizontalAlignment: Text.AlignLeft
                                        text: modelData.name || modelData.steamId
                                        font.family: T.FONT_SANS; font.pixelSize: Math.round(13 * view.s); font.weight: Font.Medium
                                        color: modelData.online ? T.INK : T.TEXT_MUTED; elide: Text.ElideRight
                                    }
                                    Row {
                                        Layout.fillWidth: true; Layout.alignment: Qt.AlignLeft
                                        spacing: 5
                                        Rectangle { width: 6; height: 6; radius: 3; color: modelData.online ? T.CONNECTED : "#CBD5E1"; anchors.verticalCenter: parent.verticalCenter }
                                        Text { text: modelData.stateName || "离线"; font.family: T.FONT_SANS; font.pixelSize: Math.round(11 * view.s); color: T.TEXT_MUTED }
                                    }
                                }

                                TactileButton {
                                    id: invBtn
                                    property bool justSent: false
                                    Layout.preferredWidth: Math.round(68 * view.s)
                                    Layout.preferredHeight: Math.round(28 * view.s)
                                    text: justSent ? "已发送" : "邀请"
                                    variant: justSent ? "ghost" : "secondary"
                                    fontSize: Math.round(12 * view.s)

                                    Timer {
                                        id: invResetTimer
                                        interval: 1500
                                        onTriggered: invBtn.justSent = false
                                    }

                                    onClicked: {
                                        invBtn.justSent = true
                                        invResetTimer.restart()
                                        view.inviteFriend(modelData.steamId)
                                    }
                                }
                            }
                        }
                    }

                    Text {
                        anchors.centerIn: parent
                        visible: !view.friendsList || view.friendsList.length === 0
                        text: "点击上方「打开 Steam 邀请弹窗」或点「刷新」加载好友"
                        font.family: T.FONT_SANS; font.pixelSize: 12; color: T.TEXT_MUTED
                        width: parent.width - 36; wrapMode: Text.WordWrap; horizontalAlignment: Text.AlignHCenter
                    }
                }
            }
        }
    }
}
