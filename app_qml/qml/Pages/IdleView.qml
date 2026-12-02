import QtQuick
import QtQuick.Layouts
import "../Components"
import "../theme.js" as T

// 全分辨率自适应双栏首页：从 880×580 到 2560×1440 铺满视口，按屏幕比例自动缩放排版密度
Item {
    id: view
    property bool animating: true
    property bool busy: false
    property string connectionState: "disconnected"
    property int gamePort: 25565
    property string targetProcess: ""
    property var processes: []
    property bool scanningProcesses: false
    property string filterText: ""

    signal createRoom()
    signal joinRoom(string lobbyId)
    signal refreshProcesses()
    signal selectProcess(var proc)

    // 在 2K/4K 屏最大化时温和放大字号与控件密度（1.0 ~ 1.22），绝不缩成芝麻
    readonly property real s: Math.max(1.0, Math.min(1.22, Math.min(width / 1280.0, height / 760.0)))
    readonly property int padX: Math.round(Math.max(24, Math.min(56, width * 0.032)))
    readonly property int padY: Math.round(Math.max(20, Math.min(44, height * 0.035)))

    readonly property var filteredProcesses: {
        var list = view.processes || []
        var q = view.filterText.trim().toLowerCase()
        if (!q) return list
        var out = []
        for (var i = 0; i < list.length; i++) {
            var p = list[i]
            var hay = (String(p.displayName || "") + " " + String(p.process || "") + " " + String(p.port || "")).toLowerCase()
            if (hay.indexOf(q) >= 0) out.push(p)
        }
        return out
    }

    RowLayout {
        anchors.fill: parent
        anchors.leftMargin: view.padX
        anchors.rightMargin: view.padX
        anchors.topMargin: view.padY
        anchors.bottomMargin: view.padY
        spacing: Math.round(24 * view.s)

        // ══ 左栏（56%）：主视觉 + 链路桥接 + 创建/加入操作 + 流程指引 ══
        ColumnLayout {
            Layout.fillWidth: true
            Layout.fillHeight: true
            Layout.preferredWidth: 56
            spacing: Math.round(20 * view.s)

            ColumnLayout {
                Layout.fillWidth: true
                spacing: Math.round(8 * view.s)

                Text {
                    text: "P2P 局域网联机"
                    font.family: T.FONT_SANS
                    font.pixelSize: Math.round(13 * view.s)
                    font.weight: Font.Medium
                    color: T.ACCENT
                }

                Text {
                    text: "把本地游戏直接连给 Steam 好友"
                    font.family: T.FONT_SANS
                    font.pixelSize: Math.round(28 * view.s)
                    font.weight: Font.DemiBold
                    color: T.INK
                }

                Text {
                    text: "在右侧点选已开启的游戏进程，创建房间并通过 Steam 一键邀请好友加入。"
                    font.family: T.FONT_SANS
                    font.pixelSize: Math.round(14 * view.s)
                    color: T.TEXT_SECONDARY
                    wrapMode: Text.WordWrap
                    Layout.fillWidth: true
                }
            }

            LinkTopologyCard {
                Layout.fillWidth: true
                Layout.preferredHeight: Math.round(118 * view.s)
                animating: view.animating
                state: view.connectionState
                leftLabel: view.targetProcess !== "" ? view.targetProcess : "默认游戏端口"
                leftSub: "127.0.0.1:" + view.gamePort
                rightLabel: "等待建房"
                rightSub: "Steam 好友邀请"
            }

            // 主操作卡片
            Rectangle {
                Layout.fillWidth: true
                implicitHeight: actionCol.implicitHeight + Math.round(44 * view.s)
                radius: T.RADIUS_LG
                color: T.SURFACE
                border.width: 1
                border.color: T.BORDER

                Rectangle {
                    anchors.left: parent.left; anchors.right: parent.right; anchors.bottom: parent.bottom
                    anchors.leftMargin: 16; anchors.rightMargin: 16
                    height: 1; color: T.BORDER_STRONG; opacity: 0.4
                }

                ColumnLayout {
                    id: actionCol
                    anchors.fill: parent
                    anchors.margins: Math.round(22 * view.s)
                    spacing: Math.round(14 * view.s)

                    TactileButton {
                        Layout.fillWidth: true
                        Layout.preferredHeight: Math.round(48 * view.s)
                        text: view.busy
                            ? "正在创建联机房间…"
                            : ("创建房间" + (view.targetProcess !== "" ? "  ·  " + view.targetProcess + " (:" + view.gamePort + ")" : "  ·  端口 :" + view.gamePort))
                        variant: "accent"
                        fontSize: Math.round(14 * view.s)
                        disabled: view.busy
                        onClicked: view.createRoom()
                    }

                    RowLayout {
                        Layout.fillWidth: true
                        spacing: Math.round(10 * view.s)

                        Rectangle {
                            Layout.fillWidth: true
                            Layout.preferredHeight: Math.round(42 * view.s)
                            radius: T.RADIUS_SM
                            color: T.BG
                            border.width: 1
                            border.color: lobbyInput.activeFocus ? T.ACCENT : T.BORDER
                            Behavior on border.color { ColorAnimation { duration: T.DUR_FAST } }

                            TextInput {
                                id: lobbyInput
                                anchors.fill: parent
                                anchors.leftMargin: 14
                                anchors.rightMargin: 14
                                verticalAlignment: Text.AlignVCenter
                                font.family: T.FONT_MONO
                                font.pixelSize: Math.round(13 * view.s)
                                color: T.INK
                                clip: true
                                onAccepted: { if (text.trim() !== "") view.joinRoom(text.trim()) }

                                Text {
                                    anchors.fill: parent
                                    verticalAlignment: Text.AlignVCenter
                                    text: "输入好友房间号，或直接点击 Steam 邀请加入…"
                                    font.family: T.FONT_SANS
                                    font.pixelSize: Math.round(13 * view.s)
                                    color: T.TEXT_MUTED
                                    visible: lobbyInput.text === ""
                                }
                            }
                        }

                        TactileButton {
                            Layout.preferredWidth: Math.round(96 * view.s)
                            Layout.preferredHeight: Math.round(42 * view.s)
                            text: "加入房间"
                            variant: "secondary"
                            fontSize: Math.round(13 * view.s)
                            disabled: lobbyInput.text.trim() === "" || view.busy
                            onClicked: view.joinRoom(lobbyInput.text.trim())
                        }
                    }
                }
            }

            Item { Layout.fillHeight: true }

            // 底部三步指引条
            RowLayout {
                Layout.fillWidth: true
                spacing: Math.round(14 * view.s)

                Repeater {
                    model: [
                        { num: "01", title: "选择进程", desc: "自动识别监听端口" },
                        { num: "02", title: "邀请好友", desc: "Steam 一键拉进房" },
                        { num: "03", title: "直连游戏", desc: "加密隧道低延迟" }
                    ]
                    delegate: Rectangle {
                        required property var modelData
                        Layout.fillWidth: true
                        Layout.preferredHeight: Math.round(62 * view.s)
                        radius: T.RADIUS_MD
                        color: T.SURFACE
                        border.width: 1
                        border.color: T.BORDER

                        RowLayout {
                            anchors.fill: parent
                            anchors.leftMargin: Math.round(16 * view.s)
                            anchors.rightMargin: Math.round(14 * view.s)
                            spacing: Math.round(12 * view.s)

                            Rectangle {
                                Layout.preferredWidth: Math.round(28 * view.s)
                                Layout.preferredHeight: Math.round(28 * view.s)
                                radius: Math.round(14 * view.s)
                                color: T.ACCENT_SOFT
                                Text {
                                    anchors.centerIn: parent
                                    text: modelData.num
                                    font.family: T.FONT_MONO
                                    font.pixelSize: Math.round(11 * view.s)
                                    font.weight: Font.DemiBold
                                    color: T.ACCENT
                                }
                            }

                            ColumnLayout {
                                Layout.fillWidth: true
                                spacing: 2
                                Text {
                                    Layout.fillWidth: true
                                    horizontalAlignment: Text.AlignLeft
                                    text: modelData.title
                                    font.family: T.FONT_SANS
                                    font.pixelSize: Math.round(13 * view.s)
                                    font.weight: Font.Medium
                                    color: T.INK
                                }
                                Text {
                                    Layout.fillWidth: true
                                    horizontalAlignment: Text.AlignLeft
                                    text: modelData.desc
                                    font.family: T.FONT_SANS
                                    font.pixelSize: Math.round(11 * view.s)
                                    color: T.TEXT_MUTED
                                    elide: Text.ElideRight
                                }
                            }
                        }
                    }
                }
            }
        }

        // ══ 右栏（44%）：本机监听进程实时选择卡片 ══
        Rectangle {
            Layout.fillWidth: true
            Layout.fillHeight: true
            Layout.preferredWidth: 44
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
                            Layout.fillWidth: true
                            horizontalAlignment: Text.AlignLeft
                            text: "本机监听进程"
                            font.family: T.FONT_SANS
                            font.pixelSize: Math.round(16 * view.s)
                            font.weight: Font.DemiBold
                            color: T.INK
                        }
                        Text {
                            Layout.fillWidth: true
                            horizontalAlignment: Text.AlignLeft
                            text: "点选已开启的游戏或服务，自动带入转发端口"
                            font.family: T.FONT_SANS
                            font.pixelSize: Math.round(12 * view.s)
                            color: T.TEXT_MUTED
                        }
                    }

                    TactileButton {
                        text: view.scanningProcesses ? "扫描中" : "刷新"
                        variant: "secondary"
                        fontSize: Math.round(12 * view.s)
                        disabled: view.scanningProcesses
                        Layout.preferredWidth: Math.round(66 * view.s)
                        Layout.preferredHeight: Math.round(32 * view.s)
                        onClicked: view.refreshProcesses()
                    }
                }

                Rectangle {
                    Layout.fillWidth: true
                    Layout.preferredHeight: Math.round(38 * view.s)
                    radius: T.RADIUS_SM
                    color: T.BG
                    border.width: 1
                    border.color: procSearch.activeFocus ? T.ACCENT : T.BORDER
                    Behavior on border.color { ColorAnimation { duration: T.DUR_FAST } }

                    TextInput {
                        id: procSearch
                        anchors.fill: parent
                        anchors.leftMargin: 12
                        anchors.rightMargin: 12
                        verticalAlignment: Text.AlignVCenter
                        font.family: T.FONT_SANS
                        font.pixelSize: Math.round(13 * view.s)
                        color: T.INK
                        clip: true
                        onTextChanged: view.filterText = text

                        Text {
                            anchors.fill: parent
                            verticalAlignment: Text.AlignVCenter
                            text: "筛选进程名、游戏名或端口号…"
                            font.family: T.FONT_SANS
                            font.pixelSize: Math.round(13 * view.s)
                            color: T.TEXT_MUTED
                            visible: procSearch.text === ""
                        }
                    }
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
                        model: view.filteredProcesses

                        delegate: Rectangle {
                            required property var modelData
                            width: ListView.view.width
                            height: Math.round(54 * view.s)
                            radius: T.RADIUS_SM
                            property bool isSelected: Number(modelData.port) === view.gamePort && (view.targetProcess === "" || view.targetProcess === modelData.displayName || view.targetProcess === modelData.process)
                            color: isSelected ? T.ACCENT_SOFT : (pArea.containsMouse ? T.SURFACE : T.SURFACE_HOVER)
                            border.width: 1
                            border.color: isSelected ? T.ACCENT : (pArea.containsMouse ? T.BORDER_STRONG : T.BORDER)
                            scale: pArea.pressed ? 0.985 : 1.0

                            Behavior on color { ColorAnimation { duration: 140 } }
                            Behavior on border.color { ColorAnimation { duration: 140 } }
                            Behavior on scale { NumberAnimation { duration: 100; easing.type: Easing.OutCubic } }

                            RowLayout {
                                anchors.fill: parent
                                anchors.leftMargin: 14
                                anchors.rightMargin: 14
                                spacing: 12

                                Rectangle {
                                    Layout.preferredWidth: Math.round(32 * view.s)
                                    Layout.preferredHeight: Math.round(32 * view.s)
                                    radius: 8
                                    color: isSelected ? T.ACCENT : (modelData.isGame ? T.ACCENT_SOFT : T.SURFACE_TINT)
                                    Text {
                                        anchors.centerIn: parent
                                        text: isSelected ? "✓" : String(modelData.displayName || "?").slice(0, 1).toUpperCase()
                                        font.family: T.FONT_SANS
                                        font.pixelSize: Math.round(13 * view.s)
                                        font.weight: Font.DemiBold
                                        color: isSelected ? "#FFFFFF" : (modelData.isGame ? T.ACCENT : T.TEXT_SECONDARY)
                                    }
                                }

                                ColumnLayout {
                                    Layout.fillWidth: true
                                    spacing: 2

                                    Row {
                                        Layout.fillWidth: true
                                        spacing: 6
                                        Text {
                                            text: modelData.displayName || modelData.process
                                            font.family: T.FONT_SANS
                                            font.pixelSize: Math.round(13 * view.s)
                                            font.weight: Font.Medium
                                            color: T.INK
                                        }
                                        Rectangle {
                                            visible: Boolean(modelData.isGame)
                                            width: 34; height: 17; radius: 4
                                            color: T.ACCENT
                                            anchors.verticalCenter: parent.verticalCenter
                                            Text { anchors.centerIn: parent; text: "游戏"; font.family: T.FONT_SANS; font.pixelSize: 10; color: "#FFFFFF" }
                                        }
                                    }

                                    Text {
                                        Layout.fillWidth: true
                                        horizontalAlignment: Text.AlignLeft
                                        text: (modelData.process || "") + " · PID " + modelData.pid
                                        font.family: T.FONT_MONO
                                        font.pixelSize: Math.round(11 * view.s)
                                        color: T.TEXT_MUTED
                                        elide: Text.ElideRight
                                    }
                                }

                                Rectangle {
                                    Layout.preferredWidth: pLbl.implicitWidth + 18
                                    Layout.preferredHeight: Math.round(26 * view.s)
                                    radius: 6
                                    color: T.SURFACE
                                    border.width: 1
                                    border.color: isSelected ? T.ACCENT : T.BORDER

                                    Text {
                                        id: pLbl
                                        anchors.centerIn: parent
                                        text: ":" + modelData.port + " " + String(modelData.protocol || "tcp").toUpperCase()
                                        font.family: T.FONT_MONO
                                        font.pixelSize: Math.round(11 * view.s)
                                        color: isSelected ? T.ACCENT : T.INK
                                    }
                                }
                            }

                            MouseArea {
                                id: pArea; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor
                                onClicked: view.selectProcess(modelData)
                            }
                        }
                    }

                    Text {
                        anchors.centerIn: parent
                        visible: view.scanningProcesses || view.filteredProcesses.length === 0
                        text: view.scanningProcesses
                            ? "正在探测本机监听端口…"
                            : "暂未发现游戏或本地服务端口，启动游戏后点「刷新」。"
                        font.family: T.FONT_SANS; font.pixelSize: 13; color: T.TEXT_MUTED
                        width: parent.width - 40; wrapMode: Text.WordWrap; horizontalAlignment: Text.AlignHCenter
                    }
                }
            }
        }
    }
}
