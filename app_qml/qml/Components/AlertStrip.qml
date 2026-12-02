import QtQuick
import QtQuick.Layouts
import "../theme.js" as T

Rectangle {
    id: strip
    property string errorText: ""

    signal retryClicked()

    readonly property bool active: errorText !== ""
    Layout.preferredHeight: active ? 44 : 0
    Layout.minimumHeight: Layout.preferredHeight
    Layout.maximumHeight: Layout.preferredHeight
    opacity: active ? 1.0 : 0.0
    clip: true
    color: T.ERROR_SOFT

    Behavior on Layout.preferredHeight { NumberAnimation { duration: T.DUR_BASE; easing.type: Easing.OutQuint } }
    Behavior on opacity { NumberAnimation { duration: T.DUR_FAST } }

    Rectangle {
        anchors.left: parent.left; anchors.right: parent.right; anchors.bottom: parent.bottom
        height: 1; color: T.ERROR_BORDER
    }

    RowLayout {
        anchors.fill: parent
        anchors.leftMargin: 24
        anchors.rightMargin: 24
        spacing: 12

        Text {
            Layout.fillWidth: true
            text: strip.errorText
            font.family: T.FONT_SANS
            font.pixelSize: 12
            color: T.ERROR
            elide: Text.ElideRight
        }

        TactileButton {
            visible: strip.errorText !== ""
            text: "重试"
            variant: "secondary"
            fontSize: 11
            Layout.preferredWidth: 56
            Layout.preferredHeight: 28
            onClicked: strip.retryClicked()
        }
    }
}
